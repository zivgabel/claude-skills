---
name: vault-ssh
description: Sign a local SSH key with HashiCorp Vault's SSH CA to mint a short-lived (10 hours) SSH certificate. Invoke with /vault-ssh, or use proactively whenever an SSH connection fails because of an expired/missing certificate or a rejected public key.
allowed-tools: PowerShell, Bash(bash:*), Read, AskUserQuestion, Bash(ssh:*), Bash(ssh-keygen:*)
---

# Vault SSH certificate signing

Some hosts only accept SSH **certificates** signed by the office Vault CA, not raw public keys. When a local key's certificate is missing or expired, `ssh` fails with things like `Permission denied (publickey)`, `no matching host key`, or the server simply rejects the key. This skill signs a local key with Vault's `ssh-client-signer2` engine and drops a **10-hour certificate** next to the key so OpenSSH auto-loads it.

**Use this skill proactively**: whenever an SSH/scp/rsync/git-over-SSH operation fails with a publickey rejection and the target is an office host, run the `sign` flow below, then retry the original operation. Don't ask the user first unless a key/role choice is genuinely ambiguous — signing is safe and idempotent (it just refreshes the cert).

Settings are read from **`~/.vaultrc`** (shell `export VAR=value` format): `VAULT_ADDR` is required; `SSH_MOUNT` and `SSH_ROLE` are optional defaults.

**Login.** The script signs as the user's own GitHub login to Vault, never with a root token:
- It uses the Vault token in `~/.vault-token` (the Vault CLI's token file, also written by `vault login` and `sk`) when that token is a valid GitHub login.
- Otherwise it logs in to Vault with the GitHub CLI's token (`gh auth token`) and saves the new Vault token to `~/.vault-token`, replacing what was there.
- A `VAULT_TOKEN` in `~/.vaultrc` or in the environment is ignored on purpose: the signing role stamps the caller's GitHub login onto the certificate, and a root or AppRole token has none.

Nothing is prompted; secrets never pass through the conversation or a command line.

## Pick the script for the OS

The same logic ships as two scripts with an identical command set, argument shape, output contract, and exit codes. **Choose by platform:**

- **Windows** → PowerShell script:
  ```
  powershell -NoProfile -ExecutionPolicy Bypass -File "<SKILL_DIR>/scripts/vault-ssh.ps1" <command> [args]
  ```
- **macOS / Linux** → bash script (needs `curl`; uses `jq`/`python3` for JSON if present, else a `sed` fallback):
  ```
  bash "<SKILL_DIR>/scripts/vault-ssh.sh" <command> [args]
  ```

Everything below uses `<command> [args]` generically — substitute the invocation above for the current OS. Flag spelling differs slightly: PowerShell uses `-Role NAME`; bash uses `--role NAME` (likewise `--mount` / `--ttl`). Both honor the `VAULT_SSH_ROLE` / `VAULT_SSH_MOUNT` / `VAULT_SSH_TTL` env vars.

## Standard flow: `sign`

```
sign
```

The script auto-detects the key and role:
- **Keys**: scans `~/.ssh/*.pub` (ignoring existing `*-cert.pub`). If exactly one, it uses it. If more than one, it emits `MULTIPLE_KEYS` and a list with the conventional **default identity marked `<-- DEFAULT`** (`id_ed25519`, else `id_ecdsa`/`id_rsa`). **Ask the user which key** (AskUserQuestion): present the default as the recommended first option, and make clear they can pick any other listed key instead. Then re-run with the chosen path: `sign <path-to.pub>`. To sign a non-default key, just pass its `.pub` path explicitly (e.g. `sign ~/.ssh/id_ed25519_work.pub`).
- **Role**: uses `SSH_ROLE` from `~/.vaultrc` when it is set. Otherwise it lists the roles under the mount (most users may not list them): if exactly one, it uses it; if more than one, it emits `MULTIPLE_ROLES` — ask the user, then pass the role (`-Role NAME` on Windows, `--role NAME` on macOS/Linux).

Interpret the output (first token of a line):

| Output | Meaning | What you do |
|---|---|---|
| `SIGNED <certPath> ...` | Certificate written next to the key (with validity/principals) | Retry the original SSH operation |
| `MULTIPLE_KEYS` (exit 3) | Several keys, none specified | Ask the user which key, re-run `sign <path.pub>` |
| `NO_KEYS` (exit 4) | No `*.pub` under `~/.ssh` | Tell the user; nothing to sign |
| `NO_ROLE` / `MULTIPLE_ROLES` (exit 5) | Role ambiguous or unlistable | Ask the user, re-run with the role flag (`-Role`/`--role`) |
| `NO_VAULTRC` (exit 2) | `~/.vaultrc` missing or lacks `VAULT_ADDR` | Tell the user to create/fix `~/.vaultrc` |
| `TOKEN_INVALID` (exit 7) | No valid GitHub login to Vault, and a new login with `gh auth token` failed (the reason is in the message) | Tell the user to run `gh auth login` (the token needs `read:org`), then retry |
| `VAULT_UNREACHABLE` (exit 6) | Network/TLS error, or the proxy in front of Vault refused the address | Needs the office network or VPN — consider the `/vpn` skill, then retry |
| `SIGN_FAILED <msg>` (exit 8) | Vault rejected signing | Show the user the message; role/policy may be wrong |

Selecting a specific key and role explicitly:

```
# Windows
powershell -NoProfile -ExecutionPolicy Bypass -File "<SKILL_DIR>/scripts/vault-ssh.ps1" sign "C:/Users/ziv/.ssh/id_ed25519.pub" -Role myrole
# macOS / Linux
bash "<SKILL_DIR>/scripts/vault-ssh.sh" sign ~/.ssh/id_ed25519.pub --role myrole
```

## Other commands

- `status` — check Vault reachability and the login (logs in if needed); prints who is logged in, the token's remaining time, and the role and mount that `sign` would use.
- `list` — list local public keys and available signer roles (useful before asking the user to choose).

## Configuration / overrides

- Signing engine mount: `SSH_MOUNT` from `~/.vaultrc`, else `ssh-client-signer2` — override with env `VAULT_SSH_MOUNT`.
- Certificate TTL defaults to `10h` — override with env `VAULT_SSH_TTL` (the role's `max_ttl` still caps it).
- Role: `SSH_ROLE` from `~/.vaultrc` — override with `-Role`/`--role` or env `VAULT_SSH_ROLE`.
- Token file: `~/.vault-token` — override with env `VAULT_SSH_TOKEN_FILE` (for testing).
- The signed certificate is written as `<key>-cert.pub` in the same directory, so OpenSSH picks it up automatically for the matching `IdentityFile`.

## Notes (tell the user if asked)

- The only credential on disk is the user's own Vault login token in `~/.vault-token` (mode 600), which expires by itself; the skill never prints it and passes it to curl on stdin.
- Certificates are short-lived by design (10 hours). Re-run `sign` whenever a cert has expired; it simply overwrites the old `*-cert.pub`.
