# Oracle read-only release inventory

Run this before reviewing a staging rollout. Use your normal Oracle deployment account. The script prints a redacted JSON inventory and requires Python 3.8 or later on the VPS. It writes no report file on the VPS.

## Run it from Windows

In PowerShell, change to the checkout containing this guide. Use your existing SSH key file and the VPS address shown in OCI. Verify the server's SSH host key through your usual trusted channel if SSH reports a change.

```powershell
$oracleAddress = Read-Host 'Oracle VPS hostname or public IP'
$oracleKey = Read-Host 'Full path to the SSH private key file'
$inventory = (Get-Content -Raw -LiteralPath '.\infrastructure\scripts\oracle-release-inventory.py').TrimStart([char]0xFEFF)
$inventory | ssh -o IdentitiesOnly=yes -i $oracleKey "ubuntu@$oracleAddress" 'python3 -'
```

If you already have the script in an existing VPS checkout, run it directly. Set the optional parameters in the same shell only if you know the relevant paths. The report omits the paths.

```bash
python3 infrastructure/scripts/oracle-release-inventory.py

# Optional parameters for the deployed checkout and configured backup locations.
CHATAPP_INVENTORY_CHECKOUT=/absolute/path/to/deployed/chatapp \
CHATAPP_INVENTORY_BACKUP_MARKER=/absolute/path/to/success-marker \
CHATAPP_INVENTORY_ENCRYPTED_BACKUP_DIR=/absolute/path/to/encrypted/archives \
python3 infrastructure/scripts/oracle-release-inventory.py
```

## What to send back

Send the JSON from one normal workload window. A second snapshot while n8n or Hermes is busy helps show shared-host headroom. Include the OCI shape's network bandwidth limit and, for the instance's NSGs and subnet security lists, the ingress **protocol, port range, and source class** such as internet, administrator range, or private subnet. Leave out IPs, CIDRs, account identifiers and resource names. The script samples current traffic passively for five seconds.

The report includes CPU, available memory and swap, filesystem and inode headroom, Docker image and volume sizes, per-container CPU and memory, visible **systemd** usage, listeners and Docker port bind scopes. It reads a summary of Caddy's loaded local admin configuration when available. The fallback adapts the standard Caddyfile in memory. The summary shows selected handler counts and known route patterns. Image revision labels and Git checkout revisions are reported separately. A checkout revision alone does not identify the code in a running container.

Host firewall output depends on the running user's permission to read nftables, iptables and UFW. A `null` field means the probe or value was unavailable. An all-interface listener establishes a local bind and requires the OCI and host rules to determine public exposure. Report backup marker age and encrypted archive metadata where available. They show freshness and size. Restorability and off-host durability require the later recovery rehearsal.

The report omits service environment values, complete Caddy configuration, hostnames, addresses, firewall sources, Compose paths, raw logs and backup file names. The inventory is for assessment. Deployment commands depend on the findings and a separate approval.
