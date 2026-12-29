#!/usr/bin/env python3
"""Bounded, external baseline collector. Run as the rootless Podman owner.

No debugger, credentials, application changes or service restarts. Output is
aggregate JSONL. CPU is measured from process ticks between samples, expressed
as percent of ONE core (unlike a host-normalized dashboard). GET probes are
unauthenticated and do not establish authenticated dashboard functionality.
"""
import argparse
import collections
import datetime
import json
import os
import pathlib
import re
import subprocess
import time


def command(args, timeout=12):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        # Do not copy arbitrary process errors or logs into the aggregate.
        raise RuntimeError("command failed: " + args[0])
    return result.stdout


def utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def database(hours):
    # Read-only session with bounded execution time. Never reads secrets or output.
    sql = """
    SELECT json_build_object(
      'jobs', (SELECT json_agg(t) FROM (
        SELECT job_id, status, count(*) runs,
          round(avg(duration_ms)) avg_ms, max(duration_ms) max_ms,
          percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) p95_ms,
          count(*) FILTER (WHERE job_id='discovery:sweep'
            AND summary->>'servers'='0') zero_server_passes
        FROM job_run WHERE started_at > now() - interval '%s hours'
        GROUP BY job_id,status) t),
      'tls_queue', (SELECT json_agg(t) FROM (
        SELECT state,count(*) operations,max(attempts) max_attempts,
          count(*) FILTER (WHERE state <> 'complete'
            AND coalesce(next_attempt_at,now()) <= now()) due,
          count(*) FILTER (WHERE state='running'
            AND leased_until < now()) expired_leases
        FROM discovery_tls_operation GROUP BY state) t),
      'discovery', (SELECT json_agg(t) FROM (
        SELECT enabled,count(*) servers,
          max(extract(epoch FROM (now()-last_scan_at))) oldest_scan_age_seconds,
          count(*) FILTER (WHERE last_scan_error IS NOT NULL) scan_errors
        FROM discovery_settings GROUP BY enabled) t),
      'db_activity', (SELECT json_agg(t) FROM (
        SELECT state,wait_event_type,count(*) connections
        FROM pg_stat_activity WHERE datname=current_database()
        GROUP BY state,wait_event_type) t));
    """ % float(hours)
    return json.loads(command([
        "podman", "exec", "-e",
        "PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=3000 -c lock_timeout=1000",
        "openship_postgres_1", "psql", "-X", "-U", "openship", "-d",
        "openship", "-Atc", sql,
    ]))


def log_summary(container, since):
    # Aggregate only; do not retain URLs, identities, log messages or payloads.
    proc = subprocess.run(
        ["podman", "logs", "--since", since, "--tail", "100000", container],
        capture_output=True, text=True, timeout=15,
    )
    if proc.returncode:
        raise RuntimeError("log collection failed")
    counts = collections.Counter()
    latencies = []
    lines = (proc.stdout + "\n" + proc.stderr).splitlines()
    for line in lines:
        for label, marker in {
            "loop_deferrals": "Event loop saturated; deferring",
            "actions_pressure_skips": "skipping this actions pass",
            "discovery_pressure_skips": "skipping this discovery sweep",
            "health_pressure_skips": "skipping this health sweep",
            "watcher_expirations": "expired; draining subscription",
            "watcher_stream_closures": "will re-arm on the next sweep tick",
            "redis_timeouts": "Redis EVALSHA timed out",
            "fatal_errors": '"severity":"fatal"',
        }.items():
            if marker in line:
                counts[label] += 1
        clean = re.sub(r"\x1b\[[0-9;]*m", "", line)
        match = re.search(r"^--> .* (\d{3}) (\d+(?:\.\d+)?)(ms|s)\s*$", clean)
        if match:
            ms = float(match[2]) * (1000 if match[3] == "s" else 1)
            latencies.append(ms)
            if int(match[1]) >= 500:
                counts["http_5xx"] += 1
    latencies.sort()
    return {
        "since": since, "counts": dict(counts), "lines": len(lines),
        "tail_may_be_truncated": len(lines) >= 100000,
        "logged_requests": len(latencies),
        "latency_ms": {
            "p50": latencies[len(latencies)//2] if latencies else None,
            "p95": latencies[int(len(latencies)*0.95)] if latencies else None,
            "max": max(latencies) if latencies else None,
            "over_5s": sum(ms >= 5000 for ms in latencies),
        },
    }


def probe(url):
    result = subprocess.run([
        "curl", "--silent", "--output", "/dev/null", "--max-time", "3",
        "--write-out", "%{http_code} %{time_total}", url,
    ], capture_output=True, text=True, timeout=5)
    fields = result.stdout.split()
    return {"status": int(fields[0]) if fields else 0,
            "seconds": float(fields[1]) if len(fields) > 1 else None,
            "curl_exit": result.returncode}


def resources(container, previous):
    info = json.loads(command(["podman", "inspect", "--format",
                              "{{json .}}", container]))
    pid = info["State"]["Pid"]
    row = {"container_id": info["Id"], "image": info.get("ImageName"),
           "started_at": info["State"]["StartedAt"],
           "restarts": info.get("RestartCount"),
           "oom_killed": info["State"].get("OOMKilled"),
           "state": info["State"].get("Status"), "pid": pid}
    if not pid:
        return row, None
    # The comm field can contain spaces; fields after its closing ')' start at 3.
    stat = pathlib.Path("/proc/%s/stat" % pid).read_text().rsplit(")", 1)[1].split()
    ticks = int(stat[11]) + int(stat[12])
    now = time.monotonic()
    identity = (info["Id"], pid, stat[19])  # process start ticks prevent PID reuse
    current = (identity, ticks, now)
    row["cpu_one_core_pct"] = (
        round(100 * (ticks-previous[1]) / os.sysconf("SC_CLK_TCK") /
              (now-previous[2]), 2)
        if previous and previous[0] == identity else None)
    for line in pathlib.Path("/proc/%s/status" % pid).read_text().splitlines():
        if line.startswith(("VmRSS:", "VmHWM:", "Threads:")):
            key, value = line.split(":", 1)
            row[key] = int(value.strip().split()[0])
    row["memory_unit"] = "KiB"
    return row, current


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True)
    parser.add_argument("--container", default="openship_api_1")
    parser.add_argument("--hours", type=float, default=48)
    parser.add_argument("--interval", type=int, default=60)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    if args.interval < 30 or not 0 < args.hours <= 72:
        parser.error("interval must be >=30 seconds; duration must be 0..72 hours")
    os.umask(0o077)
    destination = pathlib.Path(args.output)
    destination.parent.mkdir(parents=True, exist_ok=True)
    previous = None
    deadline = time.monotonic() + args.hours*3600
    next_details = 0
    log_since = "24h"
    with destination.open("a", buffering=1) as output:
        output.write(json.dumps({"type": "start", "at": utc(),
            "interval_seconds": args.interval, "duration_hours": args.hours,
            "notes": "External probes only; initial history includes previous versions/restarts. Scheduled job history excludes event sweeps; skipped passes may report success."}) + "\n")
        while time.monotonic() < deadline:
            tick = time.monotonic()
            at = utc()
            row = {"type": "sample", "at": at}
            try:
                row["resources"], previous = resources(args.container, previous)
            except Exception as error:
                row["resource_error"] = type(error).__name__
                previous = None
            for name, url in {
                "health": "http://127.0.0.1:4001/api/health",
                "anonymous_session": "http://127.0.0.1:4001/api/auth/get-session",
                "dashboard_redirect": "http://127.0.0.1:3002/",
            }.items():
                try:
                    row[name] = probe(url)
                except Exception as error:
                    row[name] = {"error": type(error).__name__}
            if tick >= next_details:
                try:
                    row["database"] = database(24 if next_details == 0 else 1/6)
                except Exception as error:
                    row["database_error"] = type(error).__name__
                try:
                    row["logs"] = log_summary(args.container, log_since)
                    # Preserve the old lower bound if collection failed.
                    log_since = at
                except Exception as error:
                    row["log_error"] = type(error).__name__
                next_details = tick + 300
            output.write(json.dumps(row) + "\n")
            if args.once:
                break
            time.sleep(max(0, min(args.interval-(time.monotonic()-tick),
                                  deadline-time.monotonic())))
        output.write(json.dumps({"type": "complete", "at": utc()}) + "\n")


if __name__ == "__main__":
    main()
