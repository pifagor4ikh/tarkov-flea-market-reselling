$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$compiler = (Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
            (Join-Path $env:windir 'Microsoft.NET\Framework\v4.0.30319\csc.exe') |
  Where-Object { Test-Path -LiteralPath $_ } |
  Select-Object -First 1

if (-not $compiler) {
  throw 'The Windows .NET Framework C# compiler (csc.exe) is required.'
}

$version = '1.0.2903.40'
$cache = Join-Path $PSScriptRoot '.build'
[IO.Directory]::CreateDirectory($cache) | Out-Null
$zip = Join-Path $cache 'webview.zip'
if (!(Test-Path -LiteralPath $zip)) {
  Invoke-WebRequest "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg" -OutFile $zip -UseBasicParsing
}
if ((Get-FileHash $zip).Hash -ne 'EF128016DD1E51C59178C827ED5B8AA3322C57AFA8675D930F8109505542AD74') {
  throw 'WebView2 SDK checksum mismatch'
}
$sdk = Join-Path $cache 'webview'
Expand-Archive $zip $sdk -Force
$lib = Join-Path $root 'runtime\webview'
[IO.Directory]::CreateDirectory($lib) | Out-Null
foreach ($file in 'lib\net462\Microsoft.Web.WebView2.Core.dll','lib\net462\Microsoft.Web.WebView2.WinForms.dll','build\native\x64\WebView2Loader.dll','LICENSE.txt','NOTICE.txt') {
  Copy-Item -LiteralPath (Join-Path $sdk $file) -Destination $lib -Force
}
$iconPath = Join-Path $PSScriptRoot 'Tarkov.ico'

$output = Join-Path $root 'Tarkov Flea Market reselling.exe'
$source = Join-Path $PSScriptRoot 'Launcher.cs'
$appVersion = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
if ($appVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Expected a numeric version in package.json' }
$versionFile = Join-Path $cache 'Version.cs'
Set-Content -LiteralPath $versionFile -Encoding ascii -Value ('[assembly: System.Reflection.AssemblyVersion("' + $appVersion + '.0")]')
& $compiler /nologo /platform:x64 /r:System.Drawing.dll "/r:$lib\Microsoft.Web.WebView2.Core.dll" "/r:$lib\Microsoft.Web.WebView2.WinForms.dll" /target:winexe /optimize+ /codepage:65001 /r:System.Net.Http.dll /r:System.Windows.Forms.dll "/win32icon:$iconPath" "/out:$output" $source $versionFile
if ($LASTEXITCODE -ne 0) {
  throw "C# compilation failed with exit code $LASTEXITCODE."
}
Write-Output $output
