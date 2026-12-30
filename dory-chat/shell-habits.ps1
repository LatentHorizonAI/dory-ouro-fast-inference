# Small stand-ins for Linux programs, used by shell-habits.cjs. One is added to a command only when the command
# uses it and Windows has no such program. They know the usual options, not all of them.

#== head
function head {
  $n = 10; $files = @()
  for ($i = 0; $i -lt $args.Count; $i++) {
    $a = "$($args[$i])"
    if ($a -match '^-(?:n|-lines=)?(\d+)$') { $n = [int]$Matches[1] }
    elseif ($a -eq '-n') { $i++; $n = [int]$args[$i] }
    elseif ($a -notlike '-?*') { $files += $a }
  }
  if ($files) { Get-Content -Path $files -TotalCount $n } else { $input | Select-Object -First $n }
}

#== tail
function tail {
  $n = 10; $files = @()
  for ($i = 0; $i -lt $args.Count; $i++) {
    $a = "$($args[$i])"
    if ($a -match '^-(?:n|-lines=)?(\d+)$') { $n = [int]$Matches[1] }
    elseif ($a -eq '-n') { $i++; $n = [int]$args[$i] }
    elseif ($a -notlike '-?*') { $files += $a }
  }
  if ($files) { Get-Content -Path $files -Tail $n } else { $input | Select-Object -Last $n }
}

#== wc
function wc {
  $files = @($args | Where-Object { "$_" -notlike '-?*' })
  $lines = @(if ($files) { Get-Content -Path $files } else { $input | Out-String -Stream -Width 4096 })
  if ("$args" -cmatch '(^| )-w') { ($lines | Measure-Object -Word).Words }
  elseif ("$args" -cmatch '(^| )-[cm]') { ($lines | Measure-Object -Character).Characters }
  else { $lines.Count }
}

#== touch
function touch {
  foreach ($file in $args) {
    if ("$file" -like '-?*') { continue }
    if (Test-Path -LiteralPath $file) { (Get-Item -LiteralPath $file).LastWriteTime = Get-Date }
    else { $null = New-Item -ItemType File -Path $file }
  }
}

#== which
function which {
  [CmdletBinding()] param([Parameter(ValueFromRemainingArguments)] $names)
  foreach ($name in $names) {
    $hit = Get-Command $name -ErrorAction Ignore | Select-Object -First 1
    if ($hit.CommandType -eq 'Application') { $hit.Source }
    elseif ($hit) { "$($hit.CommandType) $($hit.Name) $($hit.Definition)".Trim() }
    else { $PSCmdlet.WriteError([Management.Automation.ErrorRecord]::new([Exception]::new("There is no program called $name on this PC."), 'NoProgram', 'ObjectNotFound', $name)) }
  }
}

#== grep
function grep {
  $flags = ''; $pattern = $null; $files = @(); $only = $null; $before = 0; $after = 0
  for ($i = 0; $i -lt $args.Count; $i++) {
    $a = "$($args[$i])"
    if ($a -match '^--include=(.+)$') { $only = $Matches[1] }
    elseif ($a -cmatch '^-([ABC])(\d*)$') {
      $side = $Matches[1]; $count = $Matches[2]; if (!$count) { $i++; $count = $args[$i] }
      if ($side -cne 'A') { $before = [int]$count }
      if ($side -cne 'B') { $after = [int]$count }
    }
    elseif ($a -ceq '-m') { $i++ }
    elseif ($a -ceq '-e') { $i++; $pattern = "$($args[$i])" }
    elseif ($a -like '--?*') { }
    elseif ($a -cmatch '^-[a-zA-Z]+$') { $flags += $a }
    elseif ($null -eq $pattern) { $pattern = $a }
    else { $files += $a }
  }
  # In a plain Linux pattern \| \( \) \+ are the special signs.
  if ($flags -cmatch 'F') { $pattern = [regex]::Escape($pattern) } else { $pattern = $pattern -replace '\\([|+?(){}])', '$1' }
  if ($flags -cmatch 'w') { $pattern = '\b(?:' + $pattern + ')\b' }
  $how = @{ Pattern = $pattern; CaseSensitive = ($flags -cnotmatch 'i'); NotMatch = ($flags -cmatch 'v'); Context = @($before, $after) }
  $deep = $flags -cmatch '[rR]'; $named = $false
  if ($deep -and !$files) { $files = @('.') }
  if ($files) {
    $list = @(Get-ChildItem -Path $files -File -Recurse:$deep | Where-Object { !$only -or $_.Name -like $only })
    $named = $deep -or $list.Count -gt 1
    $hits = @(if ($list) { $list | Select-String @how })
  } else { $hits = @($input | Out-String -Stream -Width 4096 | Select-String @how) }
  if (!$hits) { $global:dory_empty = $true }     # for && and ||
  if ($flags -cmatch 'l') { $hits | ForEach-Object { Resolve-Path -LiteralPath $_.Path -Relative } | Select-Object -Unique; return }
  if ($flags -cmatch 'c') { $hits.Count; return }
  foreach ($hit in $hits) {
    $start = $(if ($named) { (Resolve-Path -LiteralPath $hit.Path -Relative) + ':' })
    $row = $hit.LineNumber - @($hit.Context.PreContext).Count
    foreach ($text in @($hit.Context.PreContext) + $hit.Line + @($hit.Context.PostContext)) {
      if ($null -ne $text) { $start + $(if ($flags -cmatch 'n') { "${row}:" }) + $text }
      $row++
    }
  }
}

#== find
function find {
  if ("$args" -notmatch '(^| )-(i?name|type|maxdepth)\b') { $input | & "$env:SystemRoot\System32\find.exe" $args; return }
  $from = @(); $name = '*'; $kind = ''; $how = @{ Recurse = $true; Force = $true; ErrorAction = 'SilentlyContinue' }
  for ($i = 0; $i -lt $args.Count; $i++) {
    $a = "$($args[$i])"
    if ($a -match '^-i?name$') { $i++; $name = "$($args[$i])" }
    elseif ($a -eq '-type') { $i++; $kind = "$($args[$i])" }
    elseif ($a -eq '-maxdepth') { $i++; $how.Depth = [Math]::Max(0, [int]$args[$i] - 1) }
    elseif ($a -notlike '-?*') { $from += $a }
  }
  if (!$from) { $from = @('.') }
  Get-ChildItem -Path $from @how | Where-Object { $_.Name -like $name -and (!$kind -or ($kind -eq 'd') -eq $_.PSIsContainer) } |
    ForEach-Object { Resolve-Path -LiteralPath $_.FullName -Relative }
}

#== sha256sum
function sha256sum { foreach ($f in Get-Item -Path $args) { $s = $f.OpenRead(); try { [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($s)).Replace('-', '').ToLower() + '  ' + $f.Name } finally { $s.Dispose() } } }

#== md5sum
function md5sum { foreach ($f in Get-Item -Path $args) { $s = $f.OpenRead(); try { [BitConverter]::ToString([Security.Cryptography.MD5]::Create().ComputeHash($s)).Replace('-', '').ToLower() + '  ' + $f.Name } finally { $s.Dispose() } } }

#== Compare-DoryFile
# diff a b and cmp a b, for two files or two folders. Says so when both are the same, otherwise shows what differs:
# < is only in the first, > only in the second.
function Compare-DoryFile {
  [CmdletBinding()] param([Parameter(ValueFromRemainingArguments)] [string[]] $names)
  $flags = -join ($names -match '^-\w'); $brief = $flags -cmatch 'q' -or $names -contains '--brief'
  $names = @($names -notmatch '^-'); $wrong = ''
  if ($names.Count -ne 2) { $wrong = 'It needs the names of two files or two folders.' }
  else { foreach ($n in $names) { if (!$wrong -and !(Test-Path -LiteralPath $n)) { $wrong = "There is no file or folder called $n." } } }
  if (!$wrong) {
    $a, $b = foreach ($n in $names) { Get-Item -LiteralPath $n -Force }
    if ($a.PSIsContainer -ne $b.PSIsContainer) { $wrong = 'One of them is a file and the other a folder.' }
  }
  if ($wrong) { $PSCmdlet.WriteError([Management.Automation.ErrorRecord]::new([Exception]::new($wrong), 'Diff', 'InvalidArgument', $null)); return }
  function same($p, $q) {
    if ($p.Length -ne $q.Length) { return $false }
    $sums = foreach ($f in $p, $q) { $s = [IO.File]::Open($f.FullName, 'Open', 'Read', 'ReadWrite'); try { [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($s)) } finally { $s.Dispose() } }
    $sums[0] -eq $sums[1]
  }
  if ($a.PSIsContainer) {
    $x, $y = foreach ($top in $a, $b) {
      $list = @{}
      foreach ($f in Get-ChildItem -LiteralPath $top.FullName -File -Force -Recurse:($flags -cmatch '[rR]')) { $list[$f.FullName.Substring($top.FullName.TrimEnd('\').Length + 1)] = $f }
      $list
    }
    $rows = @(foreach ($n in @($x.Keys) + @($y.Keys) | Sort-Object -Unique) {
      if (!$y[$n]) { "Only in the first: $n" } elseif (!$x[$n]) { "Only in the second: $n" } elseif (!(same $x[$n] $y[$n])) { "Different: $n" }
    })
    if ($rows) { $global:dory_empty = $true; $rows } else { Write-Host "Both folders hold the same $($x.Count) files." }
    return
  }
  # Not as output of the command, so that if (diff a b) still means: they differ.
  if (same $a $b) { Write-Host 'Both files are identical.'; return }
  $global:dory_empty = $true     # for && and ||
  $size = "($($a.Length) and $($b.Length) bytes)"
  $binary = $a.Length -gt 50MB -or $b.Length -gt 50MB
  foreach ($f in $a, $b) { if (!$binary) { $c = [byte[]]@(Get-Content -LiteralPath $f.FullName -Encoding Byte -TotalCount 4096); $binary = $c -contains 0 -and !($c[0] -in 254, 255 -and $c[1] -in 254, 255) } }
  if ($brief -or $binary) { "The files are different $size."; return }
  $x = [IO.File]::ReadAllLines($a.FullName); $y = [IO.File]::ReadAllLines($b.FullName); $kx = $x; $ky = $y
  if ($flags -cmatch '[wb]') { $gap = $(if ($flags -cmatch 'w') { '' } else { ' ' }); $kx = @($kx -replace '\s+', $gap); $ky = @($ky -replace '\s+', $gap) }
  if ($flags -cmatch 'i') { $kx = @(foreach ($s in $kx) { $s.ToLowerInvariant() }); $ky = @(foreach ($s in $ky) { $s.ToLowerInvariant() }) }
  $n = $x.Count; $m = $y.Count; $i = $j = 0; $found = $false
  while ($n -and $m -and $kx[$n - 1] -ceq $ky[$m - 1]) { $n--; $m-- }
  while ($i -lt $n -or $j -lt $m) {
    if ($i -lt $n -and $j -lt $m -and $kx[$i] -ceq $ky[$j]) { $i++; $j++; continue }
    # The nearest place where both go on with the same line. Lines without a word, like }, are no sign of that.
    $u = $n; $v = $m; $inX = [Collections.Generic.Dictionary[string, int]]::new(); $inY = [Collections.Generic.Dictionary[string, int]]::new()
    for ($k = 0; $i + $k -lt $n -or $j + $k -lt $m; $k++) {
      if ($i + $k -lt $n) { $s = $kx[$i + $k]; if ($s -match '\w' -and !$inX.ContainsKey($s)) { $inX[$s] = $i + $k } }
      if ($j + $k -lt $m) {
        $s = $ky[$j + $k]; if ($s -match '\w' -and !$inY.ContainsKey($s)) { $inY[$s] = $j + $k }
        if ($inX.ContainsKey($s)) { $u = $inX[$s]; $v = $j + $k; break }
      }
      if ($i + $k -lt $n -and $inY.ContainsKey($kx[$i + $k])) { $u = $i + $k; $v = $inY[$kx[$i + $k]]; break }
    }
    $found = $true
    $left = $(if ($u - $i -gt 1) { "$($i + 1),$u" } else { "$($i + 1)" }); $right = $(if ($v - $j -gt 1) { "$($j + 1),$v" } else { "$($j + 1)" })
    if ($u -eq $i) { "${i}a$right" } elseif ($v -eq $j) { "${left}d$j" } else { "${left}c$right" }
    for ($k = $i; $k -lt $u; $k++) { '< ' + $x[$k] }
    if ($u -gt $i -and $v -gt $j) { '---' }
    for ($k = $j; $k -lt $v; $k++) { '> ' + $y[$k] }
    $i = $u; $j = $v
  }
  if (!$found -and $flags -cmatch '[wbi]') { $global:dory_empty = $false }
  if (!$found) { "The words are the same. Only spaces, line ends or the encoding differ $size." }
}

#== New-DoryFolder
# mkdir -p: makes every missing folder, and a folder that is already there is fine.
function New-DoryFolder {
  foreach ($folder in $args) { New-Item -ItemType Directory -Force -Path $folder }
}

#== files
# Set-Content, Add-Content and Out-File of PowerShell 5.1, but UTF-8 text comes without the three extra bytes at the
# start, and text added to a file keeps that file's encoding. Scripts and tables keep the bytes: PowerShell and Excel need them.
function Get-DoryMark($path, $literal) {
  $list = @()
  foreach ($p in $path) {
    if (!$p) { continue }
    try { $f = if ($literal) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p) } else { $r = @(Resolve-Path $p -ErrorAction Ignore); if ($r) { $r.ProviderPath } else { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p) } } } catch { continue }
    foreach ($one in $f) {
      $kind = 'none'
      if ([IO.File]::Exists($one)) {
        $kind = 'utf8'
        try {
          $bytes = if ((Get-Item -LiteralPath $one).Length -lt 20MB) { [IO.File]::ReadAllBytes($one) } else { [byte[]](Get-Content -LiteralPath $one -Encoding Byte -TotalCount 4096) }
          if ($bytes.Length -eq 0) { $kind = 'none' }
          elseif ($bytes.Length -ge 2 -and $bytes[0] -eq 255 -and $bytes[1] -eq 254) { $kind = 'unicode' }
          elseif ($bytes.Length -ge 2 -and $bytes[0] -eq 254 -and $bytes[1] -eq 255) { $kind = 'bigendianunicode' }
          elseif ($bytes.Length -ge 3 -and $bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191) { $kind = 'mark' }
          else { try { [void][Text.UTF8Encoding]::new($false, $true).GetString($bytes) } catch { $kind = 'default' } }
        } catch {}
      }
      $list += [pscustomobject]@{ File = $one; Kind = $kind }
    }
  }
  , $list
}
function Clear-DoryMark($list) {
  foreach ($m in $list) {
    if ($m.Kind -eq 'mark' -or ![IO.File]::Exists($m.File)) { continue }
    try {
      $b = [IO.File]::ReadAllBytes($m.File)
      if ($b.Length -lt 3 -or $b.Length -gt 100MB -or $b[0] -ne 239 -or $b[1] -ne 187 -or $b[2] -ne 191) { continue }
      if ($m.File -match '\.(?:ps1|psm1|psd1|csv)$' -and [Text.Encoding]::UTF8.GetCharCount($b) -ne $b.Length - 2) { continue }
      $rest = [byte[]]::new($b.Length - 3); [Buffer]::BlockCopy($b, 3, $rest, 0, $rest.Length); [IO.File]::WriteAllBytes($m.File, $rest)
    } catch {}
  }
}
function Set-DoryContent {
  [CmdletBinding(DefaultParameterSetName = 'Path')]
  param([Parameter(ParameterSetName = 'Path', Mandatory = $true, Position = 0)][string[]]$Path, [Parameter(ParameterSetName = 'Literal', Mandatory = $true)][Alias('PSPath')][string[]]$LiteralPath,
    [Parameter(Position = 1, ValueFromPipeline = $true)][AllowNull()][AllowEmptyCollection()][object[]]$Value, [string]$Encoding, [switch]$NoNewline, [switch]$Force, [switch]$PassThru, [string]$Filter, [string[]]$Include, [string[]]$Exclude, [string]$Stream)
  begin {
    $mark = Get-DoryMark $(if ($Path) { $Path } else { $LiteralPath }) (!$Path)
    if (!$Encoding) { $PSBoundParameters['Encoding'] = 'utf8' }
    $c = $ExecutionContext.InvokeCommand.GetCommand('Microsoft.PowerShell.Management\Set-Content', 'Cmdlet')
    $pipe = { & $c @PSBoundParameters }.GetSteppablePipeline($MyInvocation.CommandOrigin); $pipe.Begin($PSCmdlet)
  }
  process { $pipe.Process($_) }
  end { $pipe.End(); Clear-DoryMark $mark }
}
function Add-DoryContent {
  [CmdletBinding(DefaultParameterSetName = 'Path')]
  param([Parameter(ParameterSetName = 'Path', Mandatory = $true, Position = 0)][string[]]$Path, [Parameter(ParameterSetName = 'Literal', Mandatory = $true)][Alias('PSPath')][string[]]$LiteralPath,
    [Parameter(Position = 1, ValueFromPipeline = $true)][AllowNull()][AllowEmptyCollection()][object[]]$Value, [string]$Encoding, [switch]$NoNewline, [switch]$Force, [switch]$PassThru, [string]$Filter, [string[]]$Include, [string[]]$Exclude, [string]$Stream)
  begin {
    $mark = Get-DoryMark $(if ($Path) { $Path } else { $LiteralPath }) (!$Path)
    $kind = @($mark | ForEach-Object { $_.Kind } | Where-Object { $_ -notin 'none', 'mark' })[0]
    $PSBoundParameters['Encoding'] = if ($kind) { $kind } elseif ($Encoding) { $Encoding } else { 'utf8' }
    $c = $ExecutionContext.InvokeCommand.GetCommand('Microsoft.PowerShell.Management\Add-Content', 'Cmdlet')
    $pipe = { & $c @PSBoundParameters }.GetSteppablePipeline($MyInvocation.CommandOrigin); $pipe.Begin($PSCmdlet)
  }
  process { $pipe.Process($_) }
  end { $pipe.End(); Clear-DoryMark $mark }
}
function Out-DoryFile {
  [CmdletBinding(DefaultParameterSetName = 'Path')]
  param([Parameter(ParameterSetName = 'Path', Mandatory = $true, Position = 0)][string]$FilePath, [Parameter(ParameterSetName = 'Literal', Mandatory = $true)][Alias('PSPath')][string]$LiteralPath, [Parameter(Position = 1)][string]$Encoding,
    [switch]$Append, [switch]$Force, [Alias('NoOverwrite')][switch]$NoClobber, [int]$Width, [switch]$NoNewline, [Parameter(ValueFromPipeline = $true)][psobject]$InputObject)
  begin {
    $mark = Get-DoryMark $(if ($FilePath) { $FilePath } else { $LiteralPath }) $true
    $kind = if ($Append) { @($mark | ForEach-Object { $_.Kind } | Where-Object { $_ -notin 'none', 'mark' })[0] }
    $PSBoundParameters['Encoding'] = if ($kind) { $kind } elseif ($Encoding) { $Encoding } else { 'utf8' }
    $c = $ExecutionContext.InvokeCommand.GetCommand('Microsoft.PowerShell.Utility\Out-File', 'Cmdlet')
    $pipe = { & $c @PSBoundParameters }.GetSteppablePipeline($MyInvocation.CommandOrigin); $pipe.Begin($PSCmdlet)
  }
  process { $pipe.Process($_) }
  end { $pipe.End(); Clear-DoryMark $mark }
}
