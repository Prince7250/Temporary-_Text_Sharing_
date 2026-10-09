function Wait-ForState {
    param([string]$id, [string]$expectedD1, [string]$expectedPg)
    for ($i = 0; $i -lt 30; $i++) {
        $state = Invoke-RestMethod -Uri "https://pastedrop-staging.princeagrawal7250.workers.dev/api/dr/test-integration-pg?id=$id"
        $d1 = if ($null -eq $state.d1Paste) { 'null' } else { [string]$state.d1Paste.views_remaining }
        $pg = if ($null -eq $state.pgPaste) { 'null' } else { [string]$state.pgPaste.views_remaining }
        
        Write-Host "Polling... d1: $d1, pg: $pg"
        if ($d1 -eq $expectedD1 -and $pg -eq $expectedPg) {
            return $state
        }
        Start-Sleep -Seconds 2
    }
    throw "Timeout waiting for state. Last checked d1: $d1, pg: $pg"
}

$body = @{ content = "polling test 2"; viewLimit = 1; expiration = "1h" } | ConvertTo-Json
$res = Invoke-RestMethod -Uri "https://pastedrop-staging.princeagrawal7250.workers.dev/api/pastes" -Method Post -Body $body -ContentType "application/json"
$pasteId = $res.id
Write-Host "Created paste: $pasteId"

Write-Host "Waiting for creation to sync..."
$state = Wait-ForState -id $pasteId -expectedD1 "1" -expectedPg "1"
Write-Host "Sync successful! PG Views: $($state.pgPaste.views_remaining)"

Invoke-RestMethod -Uri "https://pastedrop-staging.princeagrawal7250.workers.dev/api/pastes/$pasteId" -Method Get | Out-Null
Write-Host "Fetched paste (exhausted)"

Write-Host "Waiting for deletion to sync..."
$state = Wait-ForState -id $pasteId -expectedD1 "null" -expectedPg "null"
Write-Host "Deletion sync successful! PG Paste is null."
Write-Host "PG Tombstones: $($state.tombstones.pg.Length)"
Write-Host "D1 Tombstones: $($state.tombstones.d1.Length)"
Write-Host "Outbox states: $($state.outbox.status -join ', ')"

Write-Host "ALL TESTS PASSED."
