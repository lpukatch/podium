#!/usr/bin/env python3
"""Pace a local FFmpeg fixture and sample only its Linux process resources."""

import os
import sys
import time
from pathlib import Path

args = sys.argv[1:]
index = args.index("-i")
args[index:index] = ["-re"]
pid = os.getpid()
if os.fork() == 0:
    # Do not hold open any of the production soak's FFmpeg pipes.
    os.closerange(0, 256)
    cpu = rss = 0
    proc = Path(f"/proc/{pid}")
    while True:
        try:
            fields = (proc / "stat").read_text().rsplit(")", 1)[-1].split()
            if fields[0] == "Z":
                break
            cpu = max(cpu, int(fields[11]) + int(fields[12]))
            for line in (proc / "status").read_text().splitlines():
                if line.startswith("VmHWM:"):
                    rss = max(rss, int(line.split()[1]))
                    break
        except ProcessLookupError:
            break
        except FileNotFoundError:
            break
        time.sleep(0.1)
    with Path(os.environ["SOAK_RESOURCE_FILE"]).open("a") as output:
        print(cpu / os.sysconf("SC_CLK_TCK"), rss, file=output)
    os._exit(0)
os.execvp("ffmpeg", ["ffmpeg", *args])
