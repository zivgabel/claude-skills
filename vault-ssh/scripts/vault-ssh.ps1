#Requires -Version 5.1
<#
  vault-ssh.ps1 — sign a local SSH public key with HashiCorp Vault's SSH CA
  to produce a short-lived (10 hours) SSH certificate.

  Settings come from ~/.vaultrc (shell format): `export VAULT_ADDR=...` is required,
  `export SSH_MOUNT=...` and `export SSH_ROLE=...` are optional defaults.

  Login: the script uses the Vault token in ~/.vault-token (the Vault CLI's own token
  file, also written by `vault login`) when it is a valid GitHub login. Otherwise it
  logs in to Vault with the GitHub CLI's token (`gh auth token`) and saves the new
  Vault token there. A VAULT_TOKEN in ~/.vaultrc or in the environment is ignored on
  purpose: the signing role stamps the GitHub login of the calling token onto the
  certificate, and a root or AppRole token has none.

  Commands:
    status              - check Vault reachability + token validity
    list                - list local .ssh public keys and available signer roles
    sign [keyPubPath]   - sign a key. If keyPubPath omitted: use the only key,
                          or emit MULTIPLE_KEYS for the caller to disambiguate.

  Machine-readable output contract (first token of a line):
    NO_VAULTRC          (exit 2)  ~/.vaultrc missing or lacks VAULT_ADDR
    VAULT_UNREACHABLE   (exit 6)  network/TLS error, or blocked before reaching Vault
    TOKEN_INVALID       (exit 7)  no valid GitHub login to Vault, and logging in failed
    NO_KEYS             (exit 4)  no *.pub under ~/.ssh
    MULTIPLE_KEYS       (exit 3)  more than one key and none specified (list follows)
    NO_ROLE             (exit 5)  no signer role configured or found, and none specified
    MULTIPLE_ROLES      (exit 5)  more than one role and none specified (list follows)
    SIGN_FAILED <msg>   (exit 8)  Vault rejected the signing request
    SIGNED <certPath>   (exit 0)  success; certificate written next to the key
#>

param(
    [Parameter(Position = 0)]
    [ValidateSet('status', 'list', 'sign')]
    [string]$Command = 'sign',

    [Parameter(Position = 1)]
    [string]$KeyPath,

    [string]$Role = $env:VAULT_SSH_ROLE,
    [string]$Mount = $env:VAULT_SSH_MOUNT,
    [string]$Ttl = $(if ($env:VAULT_SSH_TTL) { $env:VAULT_SSH_TTL } else { '10h' })
)

$ErrorActionPreference = 'Stop'
$SshDir = Join-Path $HOME '.ssh'
$VaultRc = Join-Path $HOME '.vaultrc'
$TokenFile = $(if ($env:VAULT_SSH_TOKEN_FILE) { $env:VAULT_SSH_TOKEN_FILE } else { Join-Path $HOME '.vault-token' })

# Reads settings only. A VAULT_TOKEN line in the file is ignored.
function Read-VaultRc {
    if (-not (Test-Path $VaultRc)) {
        Write-Output "NO_VAULTRC (~/.vaultrc not found)"
        exit 2
    }
    $vals = @{}
    foreach ($line in Get-Content $VaultRc) {
        if ($line -match '^\s*(?:export\s+)?(VAULT_ADDR|SSH_MOUNT|SSH_ROLE)\s*=\s*(.+?)\s*$') {
            $vals[$Matches[1]] = $Matches[2].Trim('"').Trim("'")
        }
    }
    if (-not $vals['VAULT_ADDR']) {
        Write-Output "NO_VAULTRC (VAULT_ADDR missing in ~/.vaultrc)"
        exit 2
    }
    return @{ Addr = $vals['VAULT_ADDR'].TrimEnd('/'); Mount = $vals['SSH_MOUNT']; Role = $vals['SSH_ROLE']; Token = $null }
}

function Get-StatusCode($err) {
    $resp = $err.Exception.Response
    if ($resp) { return [int]$resp.StatusCode }
    return 0
}

# Calls Vault with the current token. Throws on any HTTP error; callers decide.
# The token travels in a request header inside this process, never on a command line.
function Invoke-Vault {
    param([string]$Method, [string]$Path, [hashtable]$Body)
    $uri = "$($script:V.Addr)/v1/$Path"
    $headers = @{ 'X-Vault-Token' = $script:V.Token }
    if ($Body) {
        return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers `
            -Body ($Body | ConvertTo-Json -Compress) -ContentType 'application/json'
    }
    return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers
}

# True when the current token is a valid Vault token that came from a GitHub login.
function Test-Token {
    if (-not $script:V.Token) { return $false }
    try {
        $r = Invoke-Vault -Method 'Get' -Path 'auth/token/lookup-self'
    }
    catch {
        $code = Get-StatusCode $_
        if ($code -eq 0) {
            Write-Output "VAULT_UNREACHABLE ($($_.Exception.Message))"
            exit 6
        }
        return $false
    }
    $script:Who = $r.data.display_name
    $script:TokenTtl = $r.data.ttl
    return ($script:Who -like 'github-*')
}

# Logs in to Vault with the GitHub CLI's token and saves the Vault token.
function Invoke-GitHubLogin {
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
        $script:LoginErr = 'the GitHub CLI (gh) is not installed'
        return $false
    }
    $ghToken = (& gh auth token 2>$null | Out-String).Trim()
    if (-not $ghToken) {
        $script:LoginErr = 'gh has no token (run: gh auth login)'
        return $false
    }
    try {
        $r = Invoke-RestMethod -Method 'Post' -Uri "$($script:V.Addr)/v1/auth/github/login" `
            -Body (@{ token = $ghToken } | ConvertTo-Json -Compress) -ContentType 'application/json'
    }
    catch {
        $code = Get-StatusCode $_
        if ($code -eq 0) {
            Write-Output "VAULT_UNREACHABLE ($($_.Exception.Message))"
            exit 6
        }
        $script:LoginErr = "Vault answered HTTP $code to the GitHub login (the gh token needs the read:org scope, and the account must be in the org; HTTP 403 with an HTML page means the office network or VPN is needed)"
        return $false
    }
    finally { $ghToken = $null }
    if (-not $r.auth.client_token) {
        $script:LoginErr = 'Vault returned no token'
        return $false
    }
    $script:V.Token = $r.auth.client_token
    [System.IO.File]::WriteAllText($TokenFile, $script:V.Token, (New-Object System.Text.ASCIIEncoding))
    if ($IsLinux -or $IsMacOS) { & chmod 600 $TokenFile }
    return $true
}

function Confirm-Login {
    $script:Who = $null; $script:TokenTtl = $null; $script:LoginErr = $null
    if (Test-Path $TokenFile) { $script:V.Token = (Get-Content -Raw $TokenFile).Trim() }
    if (Test-Token) { return }
    if ((Invoke-GitHubLogin) -and (Test-Token)) { return }
    $why = if ($script:LoginErr) { $script:LoginErr } else { 'not a GitHub login' }
    Write-Output "TOKEN_INVALID (no valid GitHub login to Vault in $TokenFile, and a new login failed: $why)"
    exit 7
}

function Get-PublicKeys {
    if (-not (Test-Path $SshDir)) { return @() }
    # Leading comma prevents PowerShell from unrolling a single-element result.
    return ,@(Get-ChildItem -Path $SshDir -Filter '*.pub' -File |
        Where-Object { $_.Name -notlike '*-cert.pub' } |
        Sort-Object Name)
}

function Get-Roles {
    try {
        $r = Invoke-Vault -Method 'Get' -Path "$Mount/roles?list=true"
        # Leading comma keeps this an array even for a single role (else PS
        # unrolls it to a bare string and $roles[0] indexes a char).
        return ,@($r.data.keys)
    }
    catch {
        # Listing may be denied even when signing is allowed; $null signals that.
        return $null
    }
}

# --- Load settings and make sure there is a GitHub login, for every command ---
$script:V = Read-VaultRc
# precedence: parameter, then VAULT_SSH_* env, then ~/.vaultrc, then the default
if (-not $Mount) { $Mount = $(if ($script:V.Mount) { $script:V.Mount } else { 'ssh-client-signer2' }) }
if (-not $Role) { $Role = $script:V.Role }
Confirm-Login

switch ($Command) {

    'status' {
        $roleShown = if ($Role) { $Role } else { '<not set>' }
        Write-Output "OK (Vault $($script:V.Addr) reachable; logged in as $($script:Who), token ttl $($script:TokenTtl)s; role $roleShown, mount $Mount)"
        exit 0
    }

    'list' {
        $keys = Get-PublicKeys
        Write-Output "KEYS ($($keys.Count)):"
        foreach ($k in $keys) { Write-Output "  $($k.FullName)" }
        $roles = Get-Roles
        if ($null -eq $roles) {
            Write-Output "ROLES: (cannot list - insufficient permission; specify -Role)"
        }
        else {
            Write-Output "ROLES ($($roles.Count)):"
            foreach ($ro in $roles) { Write-Output "  $ro" }
        }
        exit 0
    }

    'sign' {
        # 1. Resolve which public key to sign.
        $keys = Get-PublicKeys
        if ($keys.Count -eq 0) {
            Write-Output "NO_KEYS (no *.pub found under ~/.ssh)"
            exit 4
        }
        if ($KeyPath) {
            $resolved = if (Test-Path $KeyPath) { (Resolve-Path $KeyPath).Path }
                        elseif (Test-Path (Join-Path $SshDir $KeyPath)) { (Resolve-Path (Join-Path $SshDir $KeyPath)).Path }
                        else { $null }
            if (-not $resolved) {
                Write-Output "NO_KEYS (specified key '$KeyPath' not found)"
                exit 4
            }
            $pubFile = $resolved
        }
        elseif ($keys.Count -eq 1) {
            $pubFile = $keys[0].FullName
        }
        else {
            # Prefer the conventional default identity (id_ed25519 / id_rsa /
            # id_ecdsa) so the caller can suggest it; mark it in the list.
            $defaultNames = @('id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub')
            $default = $keys | Where-Object { $defaultNames -contains $_.Name } |
                Sort-Object { $defaultNames.IndexOf($_.Name) } | Select-Object -First 1
            Write-Output "MULTIPLE_KEYS ($($keys.Count) keys - caller must pick one; DEFAULT marked):"
            foreach ($k in $keys) {
                $tag = if ($default -and $k.FullName -eq $default.FullName) { '  <-- DEFAULT (suggest this)' } else { '' }
                Write-Output "  $($k.FullName)$tag"
            }
            exit 3
        }

        # 2. Resolve the signing role.
        if (-not $Role) {
            $roles = Get-Roles
            if ($null -eq $roles) {
                Write-Output "NO_ROLE (cannot list roles under '$Mount'; rerun with -Role <name>)"
                exit 5
            }
            elseif ($roles.Count -eq 0) {
                Write-Output "NO_ROLE (no roles configured under '$Mount')"
                exit 5
            }
            elseif ($roles.Count -eq 1) {
                $Role = $roles[0]
            }
            else {
                Write-Output "MULTIPLE_ROLES ($($roles.Count) roles - caller must pick one, pass -Role):"
                foreach ($ro in $roles) { Write-Output "  $ro" }
                exit 5
            }
        }

        # 3. Sign.
        $pubKey = (Get-Content -Raw $pubFile).Trim()
        try {
            $r = Invoke-Vault -Method 'Post' -Path "$Mount/sign/$Role" -Body @{
                public_key = $pubKey
                ttl        = $Ttl
            }
        }
        catch {
            $msg = $_.Exception.Message
            try {
                $stream = $_.Exception.Response.GetResponseStream()
                $body = (New-Object System.IO.StreamReader($stream)).ReadToEnd()
                if ($body) { $msg = $body }
            } catch {}
            Write-Output "SIGN_FAILED ($Mount/sign/$Role): $msg"
            exit 8
        }

        $signed = $r.data.signed_key
        if (-not $signed) {
            Write-Output "SIGN_FAILED (Vault returned no signed_key)"
            exit 8
        }

        # 4. Write the cert next to the key so OpenSSH auto-loads it.
        $certPath = ($pubFile -replace '\.pub$', '') + '-cert.pub'
        # Write exactly one LF-terminated line (no CRLF, no trailing blank line)
        # so ssh-keygen/OpenSSH parse it without "invalid format" noise.
        [System.IO.File]::WriteAllText($certPath, $signed.Trim() + "`n", `
            (New-Object System.Text.ASCIIEncoding))

        # 5. Report the certificate contents (validity window / principals).
        try {
            $info = & ssh-keygen -L -f $certPath 2>$null
            Write-Output "SIGNED $certPath (role=$Role, ttl=$Ttl)"
            if ($info) { $info | ForEach-Object { Write-Output "  $_" } }
        }
        catch {
            Write-Output "SIGNED $certPath (role=$Role, ttl=$Ttl)"
        }
        exit 0
    }
}
