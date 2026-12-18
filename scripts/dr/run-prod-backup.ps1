# Txtli Production Disaster Recovery - Automated Logical Backup Script (P-02)
# Environment: Production Supabase (mrdbfqqwzvnbfyivmbmh, Singapore ap-southeast-1)
# Mode: Session Mode Pooler (Port 5432) -> AES-256-GCM Authenticated Encryption

[CmdletBinding()]
param(
    [string]$HostEndpoint = "aws-0-ap-southeast-1.pooler.supabase.com",
    [int]$Port = 5432,
    [string]$Username = "postgres.mrdbfqqwzvnbfyivmbmh",
    [string]$Database = "postgres",
    [string]$BackupDir = "backups"
)

function Fail-Script([string]$Message, [int]$ExitCode = 1) {
    [Console]::ForegroundColor = [ConsoleColor]::Red
    [Console]::Error.WriteLine("`n[CRITICAL FAILURE] $Message")
    [Console]::ResetColor()
    exit $ExitCode
}

Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host " Txtli Production Logical Backup Runner (P-02)" -ForegroundColor Cyan
Write-Host " Target: $Username @ $HostEndpoint : $Port" -ForegroundColor Cyan
Write-Host "==================================================================" -ForegroundColor Cyan

# Step 1: Preflight Tool Checks
Write-Host "`n[1/7] Checking local PostgreSQL client tools..." -ForegroundColor Yellow
$pgDumpCmd = Get-Command "pg_dump" -ErrorAction SilentlyContinue
$pgRestoreCmd = Get-Command "pg_restore" -ErrorAction SilentlyContinue

if (-not $pgDumpCmd -or -not $pgRestoreCmd) {
    Fail-Script "'pg_dump' or 'pg_restore' is not found in PATH.`nPlease install PostgreSQL 17 client tools (e.g. winget install PostgreSQL.PostgreSQL.17) and restart your terminal." 1
}

$clientVer = (& pg_dump --version)
Write-Host "  Client Tool: $clientVer" -ForegroundColor Green

# Step 2: Prepare Backup Directory
Write-Host "`n[2/7] Preparing backup directory..." -ForegroundColor Yellow
if (-not (Test-Path $BackupDir)) {
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
    Write-Host "  Created directory: $BackupDir" -ForegroundColor Green
} else {
    Write-Host "  Directory exists: $BackupDir" -ForegroundColor Green
}

# Step 3: Define Unique Timestamp and Target Paths (Anti-Collision Fencing)
$Timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$RawDumpFile = Join-Path $BackupDir "txtli_prod_backup_$Timestamp.dump"
$EncDumpFile = Join-Path $BackupDir "txtli_prod_backup_$Timestamp.dump.enc"
$ManifestFile = Join-Path $BackupDir "txtli_prod_backup_$Timestamp.manifest.json"
$LatestManifestFile = Join-Path $BackupDir "latest-manifest.json"

if ((Test-Path $RawDumpFile) -or (Test-Path $EncDumpFile) -or (Test-Path $ManifestFile)) {
    Fail-Script "Collision detected: Backup or manifest file for timestamp $Timestamp already exists. Aborting." 1
}

# Step 3: Prompt for Local Encryption Key once if not already set in environment
$clearenv = $false
if (-not $env:TXTLI_BACKUP_KEY) {
    Write-Host "`n[3/7] Setting Local AES-256-GCM Backup Encryption Key..." -ForegroundColor Cyan
    Write-Host "  This key encrypts the backup artifact on disk locally (never sent to Supabase)." -ForegroundColor Gray
    $secKey = Read-Host -Prompt "Enter Local Backup Encryption Key" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secKey)
    $plainKey = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    if ([string]::IsNullOrWhiteSpace($plainKey)) {
        Fail-Script "Local encryption key cannot be empty. Aborting." 1
    }
    $env:TXTLI_BACKUP_KEY = $plainKey
    $clearenv = $true
}

try {
    # Environment Isolation Guard: Prevent ambient environment variables from overriding connection settings
    if ($env:PGUSER -and ($env:PGUSER -ne $Username)) {
        Write-Warning "Overriding ambient PGUSER ('$env:PGUSER') with configured Username ('$Username')."
    }
    $env:PGUSER = $Username

    if ($env:PGPASSWORD) {
        Write-Warning "Ambient PGPASSWORD detected in shell session. Clearing to ensure fresh interactive authentication."
        $env:PGPASSWORD = $null
    }
    if ($env:PGSERVICE) { $env:PGSERVICE = $null }
    if ($env:PGSERVICEFILE) { $env:PGSERVICEFILE = $null }
    if ($env:PGPASSFILE) { $env:PGPASSFILE = $null }

    # Step 4: Execute pg_dump
    Write-Host "`n[4/7] Executing pg_dump (Custom Format -F c)..." -ForegroundColor Yellow
    Write-Host "  Target Parameters:" -ForegroundColor Cyan
    Write-Host "    Host:     $HostEndpoint"
    Write-Host "    Port:     $Port (Session Mode Pooler)"
    Write-Host "    Username: $Username"
    Write-Host "    Database: $Database"
    Write-Host "    Format:   Custom Binary (-F c)"
    Write-Host "`n  IMPORTANT: When prompted below by pg_dump, enter your Supabase Database Password." -ForegroundColor Yellow
    Write-Host "  (This is the database password configured in Supabase Project Settings -> Database)." -ForegroundColor Gray

    & pg_dump --host="$HostEndpoint" --port=$Port --username="$Username" --dbname="$Database" -F c -b -v -f "$RawDumpFile"
    $dumpExit = $LASTEXITCODE

    if ($dumpExit -ne 0) {
        if (Test-Path $RawDumpFile) { Remove-Item $RawDumpFile -Force }
        Write-Host "`n  DIAGNOSTIC GUIDANCE:" -ForegroundColor Yellow
        Write-Host "  - Error 'password authentication failed for user ""postgres""' confirms the pooler resolved tenant '$Username', but the database password was rejected by the database." -ForegroundColor Gray
        Write-Host "  - Ensure you enter your Supabase Database Password (not your supabase.com account login password or local backup key)." -ForegroundColor Gray
        Write-Host "  - If you recently reset your database password in the dashboard, allow 2-3 minutes for the pooler cache to refresh." -ForegroundColor Gray
        Fail-Script "pg_dump failed with exit code $dumpExit. Raw dump removed." $dumpExit
    }

    if (-not (Test-Path $RawDumpFile)) {
        Fail-Script "Dump file was not created on disk: $RawDumpFile" 1
    }

    $rawItem = Get-Item $RawDumpFile
    $rawSize = $rawItem.Length
    if ($rawSize -le 10240) {
        Remove-Item $RawDumpFile -Force
        Fail-Script "Dump file size ($rawSize bytes) is suspiciously small (<= 10KB). Raw dump removed." 1
    }
    Write-Host "  Raw dump created successfully ($rawSize bytes)." -ForegroundColor Green

    # Step 5: Verify Table of Contents (TOC)
    Write-Host "`n[5/7] Verifying Table of Contents (pg_restore --list)..." -ForegroundColor Yellow
    $tocOutput = (& pg_restore --list $RawDumpFile 2>&1 | Out-String)
    $restoreExit = $LASTEXITCODE

    if ($restoreExit -ne 0) {
        Remove-Item $RawDumpFile -Force
        Fail-Script "pg_restore --list failed with exit code $restoreExit. Raw dump removed." $restoreExit
    }

    # Strict check: Table 'pastes' MUST be present in production backup TOC
    if ($tocOutput -notmatch "TABLE.*public.*pastes") {
        Remove-Item $RawDumpFile -Force
        Fail-Script "TOC verification failed: Core table 'pastes' missing from backup archive! Raw dump removed." 1
    }
    Write-Host "  Verified core table in TOC: pastes" -ForegroundColor Green

    $supplementalTables = @("system_state", "sync_tombstones")
    foreach ($tbl in $supplementalTables) {
        if ($tocOutput -match "TABLE.*public.*$tbl") {
            Write-Host "  Found verified table in TOC: $tbl" -ForegroundColor Green
        }
    }

    # Step 6: Compute Raw SHA-256 and Encrypt via AES-256-GCM
    Write-Host "`n[6/7] Computing checksum and encrypting via AES-256-GCM..." -ForegroundColor Yellow
    $rawSha256 = (Get-FileHash $RawDumpFile -Algorithm SHA256).Hash.ToLower()
    Write-Host "  Raw Dump SHA-256: $rawSha256" -ForegroundColor Gray

    node scripts/dr/backup-crypto.cjs encrypt $RawDumpFile $EncDumpFile
    $encExit = $LASTEXITCODE

    if ($encExit -ne 0 -or -not (Test-Path $EncDumpFile)) {
        Fail-Script "Encryption failed with exit code $encExit. Raw dump preserved for inspection." 1
    }

    $encItem = Get-Item $EncDumpFile
    $encSize = $encItem.Length
    $encSha256 = (Get-FileHash $EncDumpFile -Algorithm SHA256).Hash.ToLower()
    Write-Host "  Encrypted artifact created: $EncDumpFile ($encSize bytes)" -ForegroundColor Green
    Write-Host "  Encrypted SHA-256: $encSha256" -ForegroundColor Gray

    # Step 7: Integrity Verification of Encrypted Artifact
    Write-Host "`n[7/7] Verifying encrypted artifact and generating provenance manifest..." -ForegroundColor Yellow
    node scripts/dr/backup-crypto.cjs verify $EncDumpFile
    $verifyExit = $LASTEXITCODE

    if ($verifyExit -ne 0) {
        Fail-Script "Encrypted artifact failed integrity verification! Raw dump preserved." 1
    }
    Write-Host "  AEAD Authentication Tag and Ciphertext verified successfully!" -ForegroundColor Green

    # Write Provenance Manifest
    $manifest = [ordered]@{
        timestamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH\:mm\:ssZ", [System.Globalization.CultureInfo]::InvariantCulture)
        database = $Database
        project = "mrdbfqqwzvnbfyivmbmh"
        host = $HostEndpoint
        port = $Port
        rawSizeBytes = $rawSize
        rawSha256 = $rawSha256
        encryptedFile = (Split-Path $EncDumpFile -Leaf)
        encryptedSizeBytes = $encSize
        encryptedSha256 = $encSha256
        cipher = "AES-256-GCM"
        kdf = "PBKDF2-HMAC-SHA256 (600,000 iterations)"
        status = "VERIFIED"
    }

    $manifestJson = $manifest | ConvertTo-Json -Depth 4
    Set-Content -Path $ManifestFile -Value $manifestJson -Encoding utf8
    Set-Content -Path $LatestManifestFile -Value $manifestJson -Encoding utf8
    Write-Host "  Manifest written: $ManifestFile" -ForegroundColor Green

    # Safe Plaintext Removal: ONLY after verified encryption
    Remove-Item $RawDumpFile -Force
    Write-Host "  Plaintext dump securely purged from local disk." -ForegroundColor Green

    # Local Retention Pruning (Keep last 7)
    Write-Host "`nApplying local retention policy (keep last 7 backups)..." -ForegroundColor Yellow
    node scripts/dr/backup-runner.cjs prune

    Write-Host "`n==================================================================" -ForegroundColor Cyan
    Write-Host " BACKUP EXECUTION SUCCESSFUL & VERIFIED (P-02)" -ForegroundColor Green
    Write-Host " Encrypted Artifact: $EncDumpFile" -ForegroundColor Green
    Write-Host " Manifest File:      $ManifestFile" -ForegroundColor Green
    Write-Host "==================================================================" -ForegroundColor Cyan

} finally {
    if ($clearenv) {
        $env:TXTLI_BACKUP_KEY = $null
    }
}
