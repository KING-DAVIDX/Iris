# Heartbeat checks
Copy to HEARTBEAT.md to enable. Iris checks this every IRIS_HEARTBEAT_MS
(default 1h), silent unless something needs action. Example:
- Check disk/RAM with sysinfo skill; alert only if disk >85% or RAM pressure.
- Check scheduled jobs still enabled.
