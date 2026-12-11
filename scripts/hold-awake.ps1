# Holds a Windows "system required" power request while it runs, so the machine does not
# idle-sleep (the display still turns off). Started and killed by compact-while-away.
# Exits by itself after -MaxMinutes, and clears the request on any exit.
param(
  [int]$MaxMinutes = 70,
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
  [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -ne 'Offline'
}

$deadline = (Get-Date).AddMinutes($MaxMinutes)
$state = ''
try {
  while ((Get-Date) -lt $deadline) {
    $allowed = (-not $AcOnly) -or (On-Ac)
    if ($allowed) {
      [void][CompactWhileAway.Power]::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)
      $next = 'holding'
    } else {
      [void][CompactWhileAway.Power]::SetThreadExecutionState($ES_CONTINUOUS)
      $next = 'paused-battery'
    }
    if ($next -ne $state) { $state = $next; [Console]::Out.WriteLine($state); [Console]::Out.Flush() }
    Start-Sleep -Seconds 15
  }
  [Console]::Out.WriteLine('expired')
} finally {
  [void][CompactWhileAway.Power]::SetThreadExecutionState($ES_CONTINUOUS)
}
