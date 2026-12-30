$ErrorActionPreference = 'Stop'
$etc = $PSScriptRoot
if (-not $etc) { $etc = (Get-Location).Path }
$out = Join-Path $etc 'integration.out.log'
$err = Join-Path $etc 'integration.err.log'
$index = Join-Path $etc 'integration.index.html'
$cookie = Join-Path $etc 'integration.cookies.txt'
$wsJson = Join-Path $etc 'integration.workspaces.json'
Remove-Item $out,$err,$index,$cookie,$wsJson -Force -ErrorAction SilentlyContinue
$patch = (Join-Path $etc 'dev.patch.yml') -replace '\\','/'
if ($env:DSH_UNSEAL_NO_PATCH -eq '1') {
  $cmdLine = '/c dsh --profile web --no-open --port 0'
} else {
  $cmdLine = '/c dsh --profile web --patch "' + $patch + '" --no-open --port 0'
}
$proc = Start-Process -FilePath 'cmd.exe' -ArgumentList $cmdLine -PassThru -RedirectStandardOutput $out -RedirectStandardError $err -WindowStyle Hidden
try {
  $url = $null
  for ($i = 0; $i -lt 80; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Path $out) {
      $m = Select-String -Path $out -Pattern 'dsh web:\s+(http://\S+)' | Select-Object -First 1
      if ($m) { $url = $m.Matches[0].Groups[1].Value; break }
    }
    if ($proc.HasExited) { break }
  }
  if (-not $url) { throw 'server did not print URL: ' + ((Get-Content $out,$err -ErrorAction SilentlyContinue) -join "`n") }
  Write-Output "URL=$url"
  $base = $url -replace '/\?.*$',''
  & curl.exe -s -S -L -c $cookie -b $cookie $url -o $index | Out-Null
  & curl.exe -s -S -L -c $cookie -b $cookie "$base/dsh-unseal/workspaces" -o $wsJson | Out-Null
  Write-Output ("URL_HTTP_FILE_SIZE=" + (Get-Item $index).Length)
  Write-Output ("BOOT_HAS_UNSEAL=" + [bool](Select-String -Path $index -Pattern 'dsh-unseal' -SimpleMatch -Quiet))
  Write-Output ("WORKSPACES_JSON=" + (Get-Content $wsJson -Raw))
  $indexText = Get-Content $index -Raw
  if ($indexText -match '"dsh-unseal"') { Write-Output 'BOOT_ENTRY_MATCH=yes' } else { Write-Output 'BOOT_ENTRY_MATCH=no' }
} finally {
  if ($proc -and -not $proc.HasExited) {
    & taskkill.exe /PID $proc.Id /T /F | Out-Null
  }
  Start-Sleep -Milliseconds 500
}
