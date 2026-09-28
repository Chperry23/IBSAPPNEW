' Start Cabinet PM with no console window. Logs still go to logs\ next to the exe.
' Force update feed over HTTP (sync API) — SMB UNC paths fail for most tablet users.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir

syncApi = "http://172.16.10.124:3090"
updateFeed = syncApi & "/tablet-updates"
Set env = sh.Environment("PROCESS")
env("SYNC_API_URL") = syncApi
env("CABINET_PM_UPDATE_URL") = updateFeed

sh.Run """" & dir & "\CabinetPM.exe""", 0, False
