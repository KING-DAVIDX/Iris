---
name: sysinfo
description: Report host machine, RAM, disk and Iris process health
permissions: exec
---
# Sysinfo
Use exec approved commands: `uname -a`, `uptime`, `free -h`, `df -h`.
Report total/used/free RAM and disk briefly. Iris process RAM is in /status;
do not claim a process figure you did not measure.
