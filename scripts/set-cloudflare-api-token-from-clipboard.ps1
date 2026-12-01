# Securely set GitHub secret CLOUDFLARE_API_TOKEN from clipboard.
# Does not print the token. Run after copying the Cloudflare API token once.
$ErrorActionPreference = "Stop"
$repo = "xloxi-com/xloxi-smart-mailer"
$token = Get-Clipboard -Raw
if (-not $token) { throw "Clipboard is empty. Copy the Cloudflare API token first." }
$token = $token.Trim()
if ($token.Length -lt 40) { throw "Clipboard does not look like an API token (too short)." }
if ($token -match "\s") { throw "Clipboard contains whitespace; paste only the raw token." }

# Verify token can list Workers scripts on the production account before storing.
$accountId = "a6b4c2aee2d5d9a43154d2e2b2930a09"
$headers = @{ Authorization = "Bearer $token" }
try {
  $probe = Invoke-RestMethod -Method GET -Uri "https://api.cloudflare.com/client/v4/accounts/$accountId/workers/scripts" -Headers $headers
} catch {
  throw "Token rejected by Cloudflare Workers API. Create Edit Cloudflare Workers token and copy again."
}
if (-not $probe.success) {
  throw "Token auth failed against account $accountId."
}
$names = @($probe.result | ForEach-Object { $_.id })
if ($names -notcontains "xloxi-smart-mailer") {
  Write-Output "WARN: xloxi-smart-mailer not in scripts list; continuing anyway."
}

$token | gh secret set CLOUDFLARE_API_TOKEN -R $repo
Write-Output "OK: CLOUDFLARE_API_TOKEN updated for $repo (value not printed)."
Write-Output "Verified Workers API access on account $accountId."
