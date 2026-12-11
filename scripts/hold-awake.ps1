# Holds a Windows "system required" power request while it runs, so the machine does not
# idle-sleep (the display still turns off). Started and killed by compact-while-away.
# Prints its state every 15 s (the mod reads it as a heartbeat), exits by itself after
# -MaxMinutes or once the Claude Code process -ParentPid is gone, and clears the request on exit.
param(
  [int]$MaxMinutes = 70,
  [int]$ParentPid = 0,
  [switch]$AcOnly
)
$ErrorActionPreference = 'Stop'

Add-Type -Namespace CompactWhileAway -Name Power -MemberDefinition @'
[DllImport("kernel32.dll")]
public static extern uint SetThreadExecutionState(uint esFlags);
'@
Add-Type -AssemblyName System.Windows.Forms

$ES_CONTINUOUS = [uint32]'0x80000000'
$ES_SYSTEM_REQUIRED = [uint32]'0x00000001'

function On-Ac {
  [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -eq 'Online'
}

function Parent-Alive {
  if ($ParentPid -le 0) { return $true }
  $null -ne (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)
}

$deadline = (Get-Date).AddMinutes($MaxMinutes)
try {
  while ((Get-Date) -lt $deadline) {
    if (-not (Parent-Alive)) { [Console]::Out.WriteLine('parent-gone'); break }
    if ((-not $AcOnly) -or (On-Ac)) {
      [void][CompactWhileAway.Power]::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)
      [Console]::Out.WriteLine('holding')
    } else {
      [void][CompactWhileAway.Power]::SetThreadExecutionState($ES_CONTINUOUS)
      [Console]::Out.WriteLine('paused-battery')
    }
    [Console]::Out.Flush()
    Start-Sleep -Seconds 15
  }
  [Console]::Out.WriteLine('expired')
} finally {
  [void][CompactWhileAway.Power]::SetThreadExecutionState($ES_CONTINUOUS)
}
