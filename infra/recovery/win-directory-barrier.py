"""Flush only a directory handle; never open a credential file or print paths/errors."""
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import sys


def flush_directory(directory):
    if os.name != "nt":
        raise OSError("Windows barrier unavailable")
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    api.CreateFileW.restype = wintypes.HANDLE
    api.FlushFileBuffers.argtypes = [wintypes.HANDLE]
    api.FlushFileBuffers.restype = wintypes.BOOL
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    api.CloseHandle.restype = wintypes.BOOL
    # GENERIC_READ | GENERIC_WRITE, share read/write/delete, OPEN_EXISTING,
    # FILE_FLAG_BACKUP_SEMANTICS. Required write access is never bypassed.
    handle = api.CreateFileW(str(Path(directory).resolve(strict=True)), 0xC0000000, 7, None, 3, 0x02000000, None)
    if handle == ctypes.c_void_p(-1).value:
        raise OSError("Directory barrier open unavailable")
    try:
        if not api.FlushFileBuffers(handle):
            raise OSError("Directory flush unavailable")
    finally:
        if not api.CloseHandle(handle):
            raise OSError("Directory handle closure unknown")


def main():
    try:
        request = json.load(sys.stdin)
        if set(request) != {"root", "directory"}:
            raise ValueError("Bad request")
        root = Path(request["root"]).resolve(strict=True)
        directory = Path(request["directory"]).resolve(strict=True)
        if not directory.is_dir() or not directory.is_relative_to(root):
            raise ValueError("Outside scope")
        flush_directory(directory)
    except BaseException:
        print('{"directory_barrier":"UNKNOWN"}')
        return 1
    print('{"directory_barrier":"flushed"}')
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
