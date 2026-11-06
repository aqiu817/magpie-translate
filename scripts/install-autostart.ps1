$ErrorActionPreference = "Stop"
$ws = New-Object -ComObject WScript.Shell
$startup = $ws.SpecialFolders.Item("Startup")
$lnkPath = Join-Path $startup "magpie-translate 翻译服务.lnk"
$lnk = $ws.CreateShortcut($lnkPath)
$lnk.TargetPath = Join-Path $PSScriptRoot "start-server.vbs"
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.Description = "magpie-translate 本地翻译服务"
$lnk.Save()
Write-Host "  已安装开机自启：$lnkPath"
Write-Host "  （删除该快捷方式即可取消自启）"
