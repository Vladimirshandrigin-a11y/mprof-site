"""Read-only QA backup status. Log status codes only."""
import datetime as dt
import json
import os
import re
import subprocess
import sys
import urllib.request

UTC = dt.timezone.utc
ARCHIVE = re.compile(r"daily/qa-drill-(\d{8}T\d{6}Z)\.tar\.age")
SUCCESSOR = ".sha256"


def backup_status(objects, now):
    keys = {item["Key"] for item in objects if item["Size"] > 0}
    archives = {}
    for key in keys:
        match = ARCHIVE.fullmatch(key)
        if match:
            try:
                stamp = dt.datetime.strptime(match[1], "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
            except ValueError:
                continue
            if stamp <= now:
                archives[key] = stamp
    if not archives:
        return "BACKUP_MISSING"
    newest = max(archives.values())
    if not any(stamp == newest and key + SUCCESSOR in keys for key, stamp in archives.items()):
        return "BACKUP_INCOMPLETE"
    if now - newest >= dt.timedelta(hours=24):
        return "BACKUP_STALE"
    expected = now.replace(hour=2, minute=15, second=0, microsecond=0)
    if now < expected + dt.timedelta(minutes=15):
        expected -= dt.timedelta(days=1)
    if newest.date() < expected.date():
        return "BACKUP_SCHEDULE_MISSED"
    return "BACKUP_FRESH"


def check_backup(now):
    if not all(os.environ.get(key) for key in ("QA_S3_BUCKET", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")):
        return "MONITOR_NOT_CONFIGURED"
    try:
        # The CLI follows S3 result pages without GetObject. No object names are logged.
        response = subprocess.run(
            ["aws", "s3api", "list-objects-v2", "--bucket", os.environ["QA_S3_BUCKET"],
             "--prefix", "daily/", "--endpoint-url", "https://s3.twcstorage.ru",
             "--region", "ru-1", "--output", "json", "--no-cli-pager",
             "--cli-connect-timeout", "6", "--cli-read-timeout", "8"],
            capture_output=True, check=True, timeout=30,
        )
        status = backup_status(json.loads(response.stdout).get("Contents", []), now)
        if status == "BACKUP_FRESH" and os.environ.get("QA_S3_SIMULATE_MISSED_BACKUP") == "true":
            return "QA_SIMULATED_BACKUP_STALE"
        return status
    except subprocess.CalledProcessError as error:
        if any(code in error.stderr for code in (b"AccessDenied", b"InvalidAccessKeyId", b"SignatureDoesNotMatch")):
            return "S3_ACCESS_FAILED"
        return "S3_UNAVAILABLE"
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return "S3_UNAVAILABLE"


def heartbeat_status(runs, now):
    cutoff = now - dt.timedelta(hours=3)
    for run in runs:
        started = dt.datetime.fromisoformat(run["run_started_at"].replace("Z", "+00:00"))
        if run["status"] == "completed" and cutoff <= started <= now:
            return "MONITOR_HEARTBEAT_PRESENT"
    return "MONITOR_SCHEDULE_MISSED"


def check_heartbeat(now):
    url = (f'https://api.github.com/repos/{os.environ["GITHUB_REPOSITORY"]}'
           '/actions/workflows/qa-s3-backup-watch.yml/runs?event=schedule&branch=main&per_page=10')
    request = urllib.request.Request(url, headers={
        "Authorization": f'Bearer {os.environ["GH_TOKEN"]}',
        "Accept": "application/vnd.github+json",
    })
    try:
        with urllib.request.urlopen(request, timeout=12) as result:
            return heartbeat_status(json.load(result)["workflow_runs"], now)
    except (OSError, ValueError, KeyError):
        return "MONITOR_HEARTBEAT_UNAVAILABLE"


def main(mode):
    now = dt.datetime.now(UTC)
    status = check_backup(now) if mode == "backup" else check_heartbeat(now)
    print(status)
    return 0 if status in {"BACKUP_FRESH", "MONITOR_HEARTBEAT_PRESENT"} else 1


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in {"backup", "heartbeat"}:
        sys.exit("Expected backup or heartbeat")
    sys.exit(main(sys.argv[1]))
