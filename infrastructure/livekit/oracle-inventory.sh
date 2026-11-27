#!/usr/bin/env bash
# Read-only inventory. Run from an approved shell on the target host.
set -u

section() { printf '\n===== %s =====\n' "$1"; }

probe() {
  if command -v "$1" >/dev/null 2>&1; then
    "$@" || printf 'Probe failed or was unavailable: %s\n' "$1" >&2
  else
    printf 'Command unavailable: %s\n' "$1" >&2
  fi
}

section 'Snapshot and compute'
probe date -u '+%Y-%m-%dT%H:%M:%SZ'
probe uname -m
probe nproc
probe uptime
probe free -h
if [[ -r /proc/pressure/cpu && -r /proc/pressure/memory && -r /proc/pressure/io ]]; then
  for kind in cpu memory io; do
    printf '%s pressure\n' "$kind"
    cat "/proc/pressure/$kind"
  done
fi

section 'Storage and Docker usage'
probe df -Ph /
probe df -Pi /
if command -v docker >/dev/null 2>&1; then
  docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)
  if [[ -n "$docker_root" && -d "$docker_root" ]]; then
    probe df -Ph -- "$docker_root"
    probe df -Pi -- "$docker_root"
  fi
  probe docker version --format 'Client {{.Client.Version}} / Server {{.Server.Version}}'
  probe docker compose ls
  probe docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'
  probe docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.NetIO}}\t{{.BlockIO}}'
  probe docker system df
fi

section 'Current listening ports and non-container services'
probe ss -lntu
if command -v systemctl >/dev/null 2>&1; then
  probe systemctl list-units --type=service --all --no-legend --no-pager 'hermes*.service' 'n8n*.service' 'caddy*.service' 'postgresql*.service' 'redis*.service' 'coturn*.service' 'livekit*.service' 'chatapp*.service'
  probe systemctl --user list-units --type=service --all --no-legend --no-pager 'hermes*.service' 'n8n*.service' 'chatapp*.service'
fi

section 'Passive network sample (five seconds, no generated traffic)'
if command -v ip >/dev/null 2>&1; then
  iface=$(ip -o -4 route show default | awk '{for (i=1;i<NF;i++) if ($i=="dev") {print $(i+1); exit}}')
  if [[ "$iface" =~ ^[A-Za-z0-9_.:@-]+$ && -r "/sys/class/net/$iface/statistics/rx_bytes" && -r "/sys/class/net/$iface/statistics/tx_bytes" ]]; then
    rx=$(cat "/sys/class/net/$iface/statistics/rx_bytes")
    tx=$(cat "/sys/class/net/$iface/statistics/tx_bytes")
    sleep 5
    next_rx=$(cat "/sys/class/net/$iface/statistics/rx_bytes")
    next_tx=$(cat "/sys/class/net/$iface/statistics/tx_bytes")
    awk -v iface="$iface" -v rx="$rx" -v tx="$tx" -v next_rx="$next_rx" -v next_tx="$next_tx" \
      'BEGIN {
        if (next_rx < rx || next_tx < tx) print iface ": counters changed during sampling"
        else printf "%s: observed ingress %.3f Mbps, egress %.3f Mbps\n", iface, (next_rx-rx)*8/5000000, (next_tx-tx)*8/5000000
      }'
  else
    printf 'No readable default IPv4 interface counters.\n'
  fi
fi
printf 'Compare with the VNIC shape limit and traffic charts in OCI. Passive counters do not measure capacity.\n'
