# Metadata only. No key, event, credential, SQL, or file-content input/output.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $names = @($request.PSObject.Properties.Name | Sort-Object)
    if (($names -join ',') -ne 'maximumEntries,mode,root') { throw 'shape' }
    if ($request.mode -notin @('root','namespace') -or $request.root -isnot [string]) { throw 'shape' }
    if ($request.maximumEntries -lt 1 -or $request.maximumEntries -gt 2147483647) { throw 'budget' }
    $absoluteRoot = [System.IO.Path]::GetFullPath($request.root)
    if ($absoluteRoot -notmatch '^[A-Za-z]:\\') { throw 'local-root' }
    $drive = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($absoluteRoot))
    if ($drive.DriveType -ne [System.IO.DriveType]::Fixed -or $drive.DriveFormat -notin @('NTFS','ReFS')) { throw 'filesystem' }
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    try { $ownerSid = $identity.User.Value } finally { $identity.Dispose() }
    $allowed = @($ownerSid,'S-1-5-18','S-1-5-32-544')
    $writeMask = [System.Security.AccessControl.FileSystemRights]::WriteData -bor
        [System.Security.AccessControl.FileSystemRights]::AppendData -bor
        [System.Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor
        [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
        [System.Security.AccessControl.FileSystemRights]::WriteAttributes -bor
        [System.Security.AccessControl.FileSystemRights]::Delete -bor
        [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor
        [System.Security.AccessControl.FileSystemRights]::TakeOwnership
    $queue = [System.Collections.Generic.Queue[string]]::new()
    $queue.Enqueue($absoluteRoot)
    $count = 0
    while ($queue.Count -gt 0) {
        $candidate = $queue.Dequeue()
        $count++
        if ($count -gt $request.maximumEntries) { throw 'budget' }
        $item = Get-Item -LiteralPath $candidate -Force -ErrorAction Stop
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
        $acl = Get-Acl -LiteralPath $candidate -ErrorAction Stop
        if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $ownerSid) { throw 'owner' }
        $rules = $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])
        foreach ($rule in $rules) {
            if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
            if (($rule.FileSystemRights -band $writeMask) -eq 0) { continue }
            $sid = $rule.IdentityReference.Value
            if ($sid -eq 'S-1-3-0' -and ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
            if ($sid -notin $allowed) { throw 'foreign-writer' }
        }
        if ($request.mode -eq 'namespace' -and $item.PSIsContainer) {
            foreach ($child in @(Get-ChildItem -LiteralPath $candidate -Force -ErrorAction Stop)) {
                $queue.Enqueue($child.FullName)
            }
        }
    }
    if ($request.mode -eq 'root' -and -not (Get-Item -LiteralPath $absoluteRoot -Force).PSIsContainer) { throw 'directory' }
} catch {
    [Console]::Out.WriteLine('{"root_qualification":"UNKNOWN"}')
    exit 1
}
[Console]::Out.WriteLine('{"root_qualification":"qualified"}')
exit 0
