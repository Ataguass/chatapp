#!/usr/bin/env python3
"""Print a redacted Oracle host inventory using read-only probes."""

from collections import Counter
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import time


def command(*args, timeout=8):
    try:
        result = subprocess.run(args, capture_output=True, text=True, errors="replace",
                                timeout=timeout, check=False, env={**os.environ, "LC_ALL": "C"})
        return result.stdout if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def read(path):
    try:
        return Path(path).read_text()
    except (OSError, UnicodeError):
        return ""


def rows(output):
    for line in (output or "").splitlines():
        try:
            value = json.loads(line)
            if isinstance(value, dict):
                yield value
        except ValueError:
            continue


def disk(path):
    try:
        stat = os.statvfs(path)
        return {"bytes": stat.f_blocks * stat.f_frsize, "used_bytes": (stat.f_blocks - stat.f_bfree) * stat.f_frsize,
                "available_bytes": stat.f_bavail * stat.f_frsize,
                "inodes": stat.f_files, "available_inodes": stat.f_favail}
    except OSError:
        return None


def number(value):
    return int(value) if re.fullmatch(r"[0-9]{1,20}", str(value)) else None


def quantity(value):
    return value if isinstance(value, str) and re.fullmatch(
        r"[0-9.]+(?:%|[kKMGTPE]i?B|B)(?: / [0-9.]+(?:[kKMGTPE]i?B|B))?", value) else None


def endpoint(value):
    host, _, raw_port = value.rpartition(":")
    port = number(raw_port)
    if port is None or port > 65535:
        return None
    host = host.strip("[]")
    scope = ("loopback" if host.startswith("127.") or host == "::1" else
             "all-interfaces" if host in {"", "*", "0.0.0.0", "::"} else "specific-interface")
    return {"scope": scope, "port": port}


def listen_ports():
    result = command("ss", "-H", "-lntu")
    if result is None:
        return None
    return [{"protocol": fields[0], **address} for line in result.splitlines()
            if len(fields := line.split()) >= 5 and fields[0] in {"tcp", "udp"}
            and (address := endpoint(fields[4]))]


def workload(name, image, project, service):
    fields = f"{name} {image} {project} {service}".lower()
    for label, pattern in (
        ("postgresql", r"postgres"), ("redis", r"redis"), ("caddy", r"caddy"),
        ("n8n", r"\bn8n\b"), ("hermes", r"hermes"), ("livekit", r"livekit"),
        ("coturn", r"coturn|turnserver"), ("chatapp-api", r"chatapp.*\bapi\b|messaging.*\bapi\b"),
        ("chatapp-web", r"chatapp.*\bweb\b|messaging.*\bweb\b"), ("chatapp", r"chatapp|messaging"),
    ):
        if re.search(pattern, fields):
            return label
    return "other"


def checkout_revision(directory):
    if not directory.startswith("/"):
        return None
    value = (command("git", "--no-optional-locks", "-C", directory, "rev-parse", "--verify", "HEAD") or "").strip()
    return value if re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", value) else None


def volume_sizes():
    output = command("docker", "system", "df", "-v", timeout=20)
    if output is None:
        return None
    in_volumes = False
    result = []
    for line in output.splitlines():
        if line.startswith("Local Volumes space usage:"):
            in_volumes = True
        elif in_volumes and line.startswith("Build cache usage:"):
            break
        elif in_volumes and len(fields := line.split()) == 3 and (links := number(fields[1])) is not None:
            result.append({"links": links, "size": quantity(fields[2])})
    return result


def docker_inventory():
    listing = command("docker", "ps", "-a", "--format", "{{.ID}}")
    if listing is None:
        return None, [], []
    containers = []
    services = {"api": [], "caddy": []}
    checkouts = set()
    stats = {row.get("ID"): row for row in rows(command(
        "docker", "stats", "--no-stream", "--format", "{{json .}}", timeout=16))}
    format_fields = (
        "{{.Name}}|{{.Config.Image}}|{{.Image}}|{{.State.Status}}|"
        "{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.HostConfig.NetworkMode}}|"
        "{{.HostConfig.NanoCpus}}|{{.HostConfig.Memory}}|"
        '{{index .Config.Labels "com.docker.compose.project"}}|'
        '{{index .Config.Labels "com.docker.compose.service"}}|'
        '{{index .Config.Labels "com.docker.compose.project.working_dir"}}|'
        '{{index .Config.Labels "org.opencontainers.image.revision"}}'
    )
    for identifier in listing.splitlines():
        if not re.fullmatch(r"[a-f0-9]{12,64}", identifier):
            continue
        fields = (command("docker", "inspect", "--format", format_fields, identifier) or "").strip().split("|")
        if len(fields) != 12:
            continue
        name, image, image_id, state, health, network, cpu_limit, memory_limit, project, service, directory, revision = fields
        kind = workload(name, image, project, service)
        port_rows = (command("docker", "port", identifier) or "").splitlines() if state == "running" else []
        ports = [{"container": inside, **address} for line in port_rows
                 if (parts := line.split(" -> ", 1)) and len(parts) == 2
                 and re.fullmatch(r"[0-9]{1,5}/(?:tcp|udp)", inside := parts[0])
                 and (address := endpoint(parts[1]))]
        row = stats.get(identifier, {})
        entry = {"id": identifier, "workload": kind,
                 "image_id": image_id if re.fullmatch(r"sha256:[a-f0-9]{64}", image_id) else None,
                 "state": state if state in {"created", "running", "paused", "restarting", "exited", "removing", "dead"} else None,
                 "health": health if health in {"starting", "healthy", "unhealthy"} else None,
                 "network": network if network in {"host", "bridge", "none", "default"} else "other",
                 "cpu_limit_nanocpus": number(cpu_limit), "memory_limit_bytes": number(memory_limit),
                 "cpu": quantity(row.get("CPUPerc")), "memory": quantity(row.get("MemUsage")),
                 "network_io": quantity(row.get("NetIO")), "block_io": quantity(row.get("BlockIO")),
                 "published_ports": ports}
        if kind.startswith("chatapp"):
            if not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", revision):
                tagged = re.search(r":([a-f0-9]{40})(?:-(?:arm64|amd64))?$", image)
                revision = tagged.group(1) if tagged else None
            entry["image_revision"] = revision
            if source := checkout_revision(directory):
                checkouts.add(source)
            if kind == "chatapp-api" and state == "running":
                services["api"].append(identifier)
        if kind == "caddy" and state == "running":
            services["caddy"].append(identifier)
        containers.append(entry)
    root = (command("docker", "info", "--format", "{{.DockerRootDir}}") or "").strip()
    totals = [{"type": row["Type"], "total": number(row.get("TotalCount")),
               "active": number(row.get("Active")), "size": quantity(row.get("Size"))}
              for row in rows(command("docker", "system", "df", "--format", "{{json .}}", timeout=20))
              if row.get("Type") in {"Images", "Containers", "Local Volumes", "Build Cache"}]
    images = [{"id": row["ID"], "size": quantity(row.get("Size"))}
              for row in rows(command("docker", "image", "ls", "-a", "--no-trunc", "--format", "{{json .}}"))
              if isinstance(row.get("ID"), str) and re.fullmatch(r"sha256:[a-f0-9]{64}", row["ID"])]
    return ({"filesystem": disk(root) if root.startswith("/") else None, "containers": containers,
             "storage_totals": totals, "images": list({row["id"]: row for row in images}.values()),
             "volume_sizes": volume_sizes(),
             "checkout_revisions": sorted(checkouts)}, services["api"], services["caddy"])


def caddy_inventory(containers):
    source = "loaded-local-admin-config"
    output = command("curl", "--noproxy", "*", "-fsS", "--max-time", "3", "http://127.0.0.1:2019/config/")
    if output is None:
        source = "adapted-default-caddyfile"
        args = ("caddy", "adapt", "--adapter", "caddyfile", "--config", "/etc/caddy/Caddyfile")
        output = command("docker", "exec", containers[0], *args) if containers else command(*args)
    try:
        config = json.loads(output or "")
        servers = config["apps"]["http"]["servers"]
        if not isinstance(servers, dict):
            return None
        stack = [servers]
        handlers = Counter()
        paths = set()
        while stack:
            item = stack.pop()
            if isinstance(item, dict):
                if item.get("handler") in ("reverse_proxy", "authentication", "headers", "file_server", "static_response"):
                    handlers[item["handler"]] += 1
                if isinstance(item.get("path"), list):
                    paths.update(path for path in item["path"] if path in
                                 ("/v1/*", "/socket.io", "/socket.io/*", "/rtc", "/rtc/*", "/health/*"))
                stack.extend(item.values())
            elif isinstance(item, list):
                stack.extend(item)
        version_args = ("caddy", "version")
        version_output = command("docker", "exec", containers[0], *version_args) if containers else command(*version_args)
        version = re.match(r"^v[0-9]+\.[0-9]+\.[0-9]+\b", version_output or "")
        return {"source": source, "version": version.group() if version else None,
                "http_servers": len(servers), "selected_handlers": handlers,
                "recognized_route_paths": sorted(paths)}
    except (ValueError, KeyError, TypeError):
        return None


def os_service_usage():
    services = {}
    for family in ("n8n", "hermes", "postgresql", "redis", "caddy", "coturn", "livekit", "chatapp"):
        found = []
        for scope in ((), ("--user",)):
            units = command("systemctl", *scope, "list-units", "--type=service", "--all",
                            "--no-legend", "--no-pager", "--plain", family + "*.service")
            for line in (units or "").splitlines():
                words = line.split()
                if not words or not re.fullmatch(re.escape(family) + r"[a-zA-Z0-9_.@-]*\.service", words[0]):
                    continue
                details = command("systemctl", *scope, "show", "--property=ActiveState,MemoryCurrent,CPUUsageNSec,TasksCurrent", words[0])
                values = dict(field.split("=", 1) for field in (details or "").splitlines() if "=" in field)
                if values:
                    found.append({"scope": "user" if scope else "system", "state": values.get("ActiveState")
                                  if values.get("ActiveState") in {"active", "inactive", "failed", "activating", "deactivating"} else None,
                                  "memory_bytes": number(values.get("MemoryCurrent")), "cpu_time_ns": number(values.get("CPUUsageNSec")),
                                  "tasks": number(values.get("TasksCurrent"))})
        if found:
            services[family] = found
    return services


def firewall():
    ufw = command("ufw", "status")
    result = {"ufw": next((value for value in ("active", "inactive") if f"Status: {value}" in (ufw or "")), None)}
    try:
        entries = json.loads(command("nft", "-j", "list", "ruleset") or "")["nftables"]
        result["nft_rule_count"] = sum("rule" in entry for entry in entries)
        result["nft_base_chains"] = [
            {key: chain[key] for key, values in (("family", ("ip", "ip6", "inet", "arp", "bridge", "netdev")),
             ("hook", ("input", "output", "forward", "prerouting", "postrouting", "ingress")),
             ("policy", ("accept", "drop"))) if chain.get(key) in values}
            for entry in entries if (chain := entry.get("chain")) and "hook" in chain]
    except (ValueError, KeyError, TypeError):
        result["nft_rule_count"] = None
    for family, name in (("ipv4", "iptables"), ("ipv6", "ip6tables")):
        output = command(name, "-S")
        result[family] = None if output is None else {
            "policy": {chain: policy for chain, policy in re.findall(r"^-P (INPUT|OUTPUT|FORWARD) (ACCEPT|DROP)$", output, re.M)},
            "filter_rule_count": sum(line.startswith("-A ") for line in output.splitlines())}
    return result


def network():
    v4 = command("ip", "-o", "-4", "route", "show", "default")
    v6 = command("ip", "-o", "-6", "route", "show", "default")
    result = {"ipv4_default_routes": len(v4.splitlines()) if v4 is not None else None,
              "ipv6_default_routes": len(v6.splitlines()) if v6 is not None else None,
              "ipv4_forwarding": number(read("/proc/sys/net/ipv4/ip_forward").strip()), "passive_traffic_mbps": None}
    match = re.search(r"(?:^| )dev ([a-zA-Z0-9_.:@-]{1,32})(?: |$)", v4 or "")
    if match:
        path = Path("/sys/class/net") / match[1] / "statistics"
        before = [number(read(path / (name + "_bytes")).strip()) for name in ("rx", "tx")]
        if None not in before:
            start = time.monotonic()
            time.sleep(5)
            after = [number(read(path / (name + "_bytes")).strip()) for name in ("rx", "tx")]
            elapsed = time.monotonic() - start
            if None not in after and all(b <= a for b, a in zip(before, after)):
                result["passive_traffic_mbps"] = {name: round((a - b) * 8 / elapsed / 1e6, 3)
                                                  for name, a, b in zip(("ingress", "egress"), after, before)}
    return result


def backup(api_containers):
    marker = os.getenv("CHATAPP_INVENTORY_BACKUP_MARKER", "")
    destination = os.getenv("CHATAPP_INVENTORY_ENCRYPTED_BACKUP_DIR", "")
    result = {"app_reported_backup_age_seconds": None, "marker_age_seconds": None,
              "newest_encrypted_archive_age_seconds": None, "newest_encrypted_archive_bytes": None}
    if api_containers:
        script = ("fetch('http://127.0.0.1:4081/metrics',{signal:AbortSignal.timeout(2800)}).then(async r=>{"
                  "if(!r.ok)return;const m=/^chatapp_backup_age_seconds ([0-9]{1,12})$/m.exec(await r.text());"
                  "if(m)console.log(m[1])}).catch(()=>{})")
        result["app_reported_backup_age_seconds"] = number((command("docker", "exec", api_containers[0], "node", "-e", script) or "").strip())
    if marker:
        try:
            with Path(marker).open() as file:
                stamp = number(file.read(40).strip())
            if stamp is not None and 0 < stamp <= time.time():
                result["marker_age_seconds"] = int(time.time() - stamp)
        except (OSError, UnicodeError):
            pass
    if destination:
        archives = []
        try:
            for file in Path(destination).glob("chatapp-*.tar.age"):
                if not file.is_symlink() and file.is_file():
                    stat = file.stat()
                    archives.append((stat.st_mtime, stat.st_size))
        except OSError:
            pass
        if archives:
            stamp, size = max(archives)
            result.update(newest_encrypted_archive_age_seconds=max(0, int(time.time() - stamp)),
                          newest_encrypted_archive_bytes=size)
    return result


def main():
    memory = {key: number(value) for key, value in re.findall(
        r"^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+) kB$", read("/proc/meminfo"), re.M)}
    docker, api, caddy = docker_inventory()
    print(json.dumps({
        "sample_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "cpu": {"architecture": platform.machine(), "logical_cores": os.cpu_count(),
                "load_average": os.getloadavg() if hasattr(os, "getloadavg") else None},
        "memory_kib": memory, "root_filesystem": disk("/"), "docker": docker,
        "tcp_udp_listeners": listen_ports(), "caddy": caddy_inventory(caddy),
        "explicit_checkout_revision": checkout_revision(os.getenv("CHATAPP_INVENTORY_CHECKOUT", "")),
        "systemd_workloads": os_service_usage(), "firewall": firewall(), "network": network(), "backup": backup(api),
    }, indent=2))


if __name__ == "__main__":
    main()
