$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
if ($env:GITHUB_REF_TYPE -eq 'tag' -and $env:GITHUB_REF_NAME -ne "v$version") { throw 'Tag and package version differ' }
$exe = & "$root\launcher\Build.ps1"
$build = Join-Path $root 'launcher\.build'
$node = 'node-v24.24.0-win-x64'
$archive = Join-Path $build "$node.zip"
if (!(Test-Path -LiteralPath $archive)) {
  Invoke-WebRequest "https://nodejs.org/dist/v24.24.0/$node.zip" -OutFile $archive -UseBasicParsing
}
if ((Get-FileHash $archive).Hash -ne '97CDE0E6F2BFC44422CDB37EA507CA06F257B8BD70852EE532D44684E46561FC') {
  throw 'Node.js checksum mismatch'
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$stage = Join-Path $build ([guid]::NewGuid().ToString())
$app = Join-Path $stage 'Tarkov Flea Market'
$runtime = Join-Path $app 'runtime'
[IO.Directory]::CreateDirectory("$runtime\webview") | Out-Null
$zip = [IO.Compression.ZipFile]::OpenRead($archive)
try {
  [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry("$node/node.exe"), "$runtime\node.exe")
  [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry("$node/LICENSE"), "$runtime\NODE-LICENSE.txt")
} finally { $zip.Dispose() }
& "$runtime\node.exe" --test test/*.test.mjs
if ($LASTEXITCODE) { throw 'Tests failed' }
Copy-Item -LiteralPath $exe,'server.mjs','package.json','LICENSE','START.txt' -Destination $app
foreach ($file in 'Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll','LICENSE.txt','NOTICE.txt') {
  Copy-Item -LiteralPath "runtime\webview\$file" -Destination "$runtime\webview"
}
foreach ($file in (git ls-files -- src public)) {
  $target = Join-Path $app $file
  [IO.Directory]::CreateDirectory((Split-Path -Parent $target)) | Out-Null
  Copy-Item -LiteralPath $file -Destination $target
}
if ($LASTEXITCODE) { throw 'Cannot list application files' }
& "$runtime\node.exe" scripts/smoke.mjs $app
if ($LASTEXITCODE) { throw 'Smoke test failed' }
$dist = Join-Path $root 'dist'
[IO.Directory]::CreateDirectory($dist) | Out-Null
$name = 'Tarkov-Flea-Market-Reselling-win-x64.zip'
$output = Join-Path $dist $name
[IO.Compression.ZipFile]::CreateFromDirectory($stage, "$stage.zip")
Move-Item -LiteralPath "$stage.zip" -Destination $output -Force
$hash = (Get-FileHash $output).Hash.ToLowerInvariant()
Set-Content -LiteralPath "$output.sha256" -Value "$hash  $name" -Encoding ascii
Write-Output "$output $hash"
if ((Split-Path -Parent (Resolve-Path -LiteralPath $stage).Path) -eq $build) {
  Remove-Item -LiteralPath $stage -Recurse -Force
}
