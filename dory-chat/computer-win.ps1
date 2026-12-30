param([Parameter(Mandatory=$true)][string]$PayloadBase64)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$OutputEncoding=[Console]::OutputEncoding
try {
  $q=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PayloadBase64)) | ConvertFrom-Json
  $cancelReader=[IO.StreamReader]::new([Console]::OpenStandardInput())
  $cancelRead=$cancelReader.ReadLineAsync()
  function CheckCancelled {if($cancelRead.IsCompleted -and $cancelRead.Result -eq 'cancel'){throw 'Computer action cancelled.'}}
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class DoryComputerNative {
 [StructLayout(LayoutKind.Sequential)] public struct POINT {public int X,Y;}
 [StructLayout(LayoutKind.Sequential)] public struct MSG {public IntPtr hwnd;public uint message;public UIntPtr wParam;public IntPtr lParam;public uint time;public POINT pt;public uint privateValue;}
 [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO {public uint cbSize,dwTime;}
 [StructLayout(LayoutKind.Sequential)] public struct RECT {public int Left,Top,Right,Bottom;}
 [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {public int dx,dy;public uint mouseData,dwFlags,time;public UIntPtr dwExtraInfo;}
 [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {public ushort wVk,wScan;public uint dwFlags,time;public UIntPtr dwExtraInfo;}
 [StructLayout(LayoutKind.Explicit)] public struct UNION {[FieldOffset(0)]public MOUSEINPUT mi;[FieldOffset(0)]public KEYBDINPUT ki;}
 [StructLayout(LayoutKind.Sequential)] public struct INPUT {public uint type;public UNION U;}
 public delegate bool EnumProc(IntPtr h,IntPtr p);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
 [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint flags);
 [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);
 [DllImport("user32.dll",EntryPoint="SetForegroundWindow")] static extern bool NativeSetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] static extern IntPtr SetActiveWindow(IntPtr h);
 [DllImport("user32.dll",SetLastError=true)] static extern bool AttachThreadInput(uint from,uint to,bool attach);
 [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
 [DllImport("user32.dll")] static extern bool PeekMessage(out MSG message,IntPtr window,uint min,uint max,uint remove);
 [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
 [DllImport("user32.dll",SetLastError=true)] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
 [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool GetUserObjectInformation(IntPtr handle,int index,StringBuilder name,int bytes,out int needed);
 [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out RECT r);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb,IntPtr p);
 [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
 [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int k);
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("user32.dll",EntryPoint="SendInput",SetLastError=true)] static extern uint NativeSendInput(uint n,INPUT[] a,int s);
 public static uint SendInputCalls=0;
 public static bool PrivateTest=false;
 static IntPtr armedWindow=IntPtr.Zero;static uint armedInputTick;
 static string DesktopName(IntPtr handle){if(handle==IntPtr.Zero)throw new Exception("Desktop identity is unavailable.");var name=new StringBuilder(256);int needed;if(!GetUserObjectInformation(handle,2,name,512,out needed))throw new Exception("Desktop identity is unavailable.");return name.ToString();}
 public static string CurrentDesktop(){return DesktopName(GetThreadDesktop(GetCurrentThreadId()));}
 public static string InputDesktop(){IntPtr h=OpenInputDesktop(0,false,1);if(h==IntPtr.Zero)throw new Exception("The input desktop is unavailable or protected.");try{return DesktopName(h);}finally{CloseDesktop(h);}}
 public static uint ThreadOf(IntPtr h){uint p;return GetWindowThreadProcessId(h,out p);}
 public static void SameDesktop(IntPtr h){if(DesktopName(GetThreadDesktop(ThreadOf(h)))!=CurrentDesktop())throw new Exception("The target belongs to another desktop.");}
 public static void Configure(string privateName){if(!String.IsNullOrEmpty(privateName)){if(!System.Text.RegularExpressions.Regex.IsMatch(privateName,"^DoryPrivate_[a-f0-9]{24}$")||CurrentDesktop()!=privateName||InputDesktop()==privateName)throw new Exception("Private test desktop isolation check failed.");PrivateTest=true;}}
 public static void Interactive(){if(PrivateTest)throw new Exception("Foreground operations and SendInput are disabled in private-desktop tests.");if(CurrentDesktop()!=InputDesktop())throw new Exception("The helper is not on the input desktop.");}
 public static bool SetForegroundWindow(IntPtr h){Interactive();SameDesktop(h);return NativeSetForegroundWindow(h);}
 public static uint InputTick(){var i=new LASTINPUTINFO();i.cbSize=(uint)Marshal.SizeOf(typeof(LASTINPUTINFO));if(!GetLastInputInfo(ref i))throw new Exception("Input activity could not be checked.");return i.dwTime;}
 public static bool AnyKeyDown(){for(int k=1;k<255;k++)if((GetAsyncKeyState(k)&0x8000)!=0)return true;return false;}
 public static bool PointOnWindow(IntPtr target,int x,int y){var p=new POINT{X=x,Y=y};IntPtr h=WindowFromPoint(p);return h!=IntPtr.Zero&&GetAncestor(h,2)==target;}
 public static void ArmInput(IntPtr target,uint inputTick){Interactive();SameDesktop(target);if(GetForegroundWindow()!=target||InputTick()!=inputTick||AnyKeyDown())throw new Exception("User input or foreground changed. No requested input was sent.");armedWindow=target;armedInputTick=inputTick;}
 public interface IFocusApi {bool Attach(uint from,uint to,bool attach);void Check();bool Activate(IntPtr target);}
 public static bool RunAttached(IFocusApi api,uint self,uint foregroundThread,uint targetThread,IntPtr target){
  var attached=new List<uint>();
  try{foreach(uint other in new[]{foregroundThread,targetThread}){if(other==0||other==self||attached.Contains(other))continue;api.Check();if(!api.Attach(self,other,true))throw new Exception("Windows refused a temporary input-thread attachment.");attached.Add(other);}api.Check();bool focused=api.Activate(target);api.Check();return focused;}
  finally{bool failed=false;for(int i=attached.Count-1;i>=0;i--){try{if(!api.Attach(self,attached[i],false))failed=true;}catch{failed=true;}}if(failed)throw new Exception("Temporary input-thread detachment failed. No requested input was sent.");}
 }
 sealed class NativeFocusApi:IFocusApi {
  readonly IntPtr target,originalForeground;readonly uint pid,tick;readonly string started,title;readonly RECT bounds;
  public NativeFocusApi(IntPtr target,IntPtr foreground,uint pid,string started,string title,uint tick){this.target=target;this.originalForeground=foreground;this.pid=pid;this.started=started;this.title=title;this.tick=tick;if(!GetWindowRect(target,out bounds))throw new Exception("Target bounds are unavailable.");}
  public bool Attach(uint from,uint to,bool attach){return AttachThreadInput(from,to,attach);}
  public void Check(){Interactive();SameDesktop(target);if(AnyKeyDown()||InputTick()!=tick)throw new Exception("User input changed during focus. No requested input was sent.");IntPtr fg=GetForegroundWindow();if(fg!=originalForeground&&fg!=target)throw new Exception("Foreground changed during focus. No requested input was sent.");ValidateTarget(target,pid,started,title);RECT now;if(!GetWindowRect(target,out now)||now.Left!=bounds.Left||now.Top!=bounds.Top||now.Right!=bounds.Right||now.Bottom!=bounds.Bottom)throw new Exception("Target moved during focus. No requested input was sent.");}
  public bool Activate(IntPtr h){Check();SetForegroundWindow(h);Check();if(GetForegroundWindow()==h)SetActiveWindow(h);Check();return GetForegroundWindow()==h;}
 }
 public static void ValidateTarget(IntPtr h,uint pid,string started,string title){if(!IsWindow(h)||Pid(h)!=pid||Title(h)!=title)throw new Exception("The observed window identity changed.");using(var p=System.Diagnostics.Process.GetProcessById((int)pid)){if(p.StartTime.ToUniversalTime().Ticks.ToString()!=started)throw new Exception("The observed process identity changed.");}}
 public static bool AttachedFocus(IntPtr target,uint pid,string started,string title,uint tick){Interactive();SameDesktop(target);if(AnyKeyDown())throw new Exception("Input must be idle before focus acquisition.");IntPtr foreground=GetForegroundWindow();if(foreground!=IntPtr.Zero)SameDesktop(foreground);MSG ignored;PeekMessage(out ignored,IntPtr.Zero,0,0,0);var api=new NativeFocusApi(target,foreground,pid,started,title,tick);return RunAttached(api,GetCurrentThreadId(),ThreadOf(foreground),ThreadOf(target),target);}
 public static string Title(IntPtr h){var s=new StringBuilder(512);GetWindowText(h,s,s.Capacity);return s.ToString();}
 public static uint Pid(IntPtr h){uint p;GetWindowThreadProcessId(h,out p);return p;}
 public static IntPtr[] Windows(){var a=new List<IntPtr>();EnumWindows(delegate(IntPtr h,IntPtr p){if(IsWindowVisible(h)&&Title(h).Length>0)a.Add(h);return a.Count<64;},IntPtr.Zero);return a.ToArray();}
 public static string[] HeldKeys(){int[] codes={1,2,16,17,18,91,92};string[] names={"LEFT_MOUSE","RIGHT_MOUSE","SHIFT","CTRL","ALT","LEFT_WIN","RIGHT_WIN"};var held=new List<string>();for(int i=0;i<codes.Length;i++)if((GetAsyncKeyState(codes[i])&0x8000)!=0)held.Add(names[i]);return held.ToArray();}
 public static void IdleKeys(){var timer=System.Diagnostics.Stopwatch.StartNew();string[] held;while((held=HeldKeys()).Length>0&&timer.ElapsedMilliseconds<2000)System.Threading.Thread.Sleep(25);if(held.Length>0)throw new Exception("Mouse button or modifier still held after 2 seconds: "+String.Join(", ",held)+". Release it and observe again.");}
 static INPUT Mouse(uint flags,int x=0,int y=0,uint data=0){var a=new INPUT();a.type=0;a.U.mi=new MOUSEINPUT{dx=x,dy=y,mouseData=data,dwFlags=flags};return a;}
 static INPUT Key(ushort vk,ushort scan,uint flags){if((vk>=33&&vk<=40)||vk==45||vk==46||vk==91||vk==92)flags|=1;var a=new INPUT();a.type=1;a.U.ki=new KEYBDINPUT{wVk=vk,wScan=scan,dwFlags=flags};return a;}
 static INPUT Move(int x,int y){int l=GetSystemMetrics(76),t=GetSystemMetrics(77),w=GetSystemMetrics(78),h=GetSystemMetrics(79);return Mouse(0xC001,(int)Math.Round((x-l)*65535.0/Math.Max(1,w-1)),(int)Math.Round((y-t)*65535.0/Math.Max(1,h-1)));}
 static void Send(INPUT[] a){Interactive();if(armedWindow==IntPtr.Zero||GetForegroundWindow()!=armedWindow||InputTick()!=armedInputTick||AnyKeyDown())throw new Exception("Input target is no longer armed. No requested input was sent.");armedWindow=IntPtr.Zero;SendInputCalls++;if(NativeSendInput((uint)a.Length,a,Marshal.SizeOf(typeof(INPUT)))!=(uint)a.Length)throw new Exception("Windows did not accept all input. Observe the result; do not blindly retry. Elevated or protected windows may reject input.");}
 public static void Click(int x,int y,string button){var a=new List<INPUT>();a.Add(Move(x,y));uint d=button=="right"?8u:2u,u=button=="right"?16u:4u;int n=button=="double"?2:1;for(int i=0;i<n;i++){a.Add(Mouse(d));a.Add(Mouse(u));}Send(a.ToArray());}
 public static void Scroll(int x,int y,string direction,int n){int delta=120*n*(direction=="up"||direction=="right"?1:-1);Send(new[]{Move(x,y),Mouse(direction=="left"||direction=="right"?0x1000u:0x800u,0,0,unchecked((uint)delta))});}
 public static void Text(string text){var a=new List<INPUT>();for(int i=0;i<text.Length;i++){char c=text[i];if(c=='\r'){if(i+1<text.Length&&text[i+1]=='\n')continue;c='\n';}if(c=='\n'||c=='\t'){ushort vk=(ushort)(c=='\n'?13:9);a.Add(Key(vk,0,0));a.Add(Key(vk,0,2));}else{a.Add(Key(0,c,4));a.Add(Key(0,c,6));}}Send(a.ToArray());}
 public static void Chord(ushort[] keys){var a=new List<INPUT>();foreach(ushort k in keys)a.Add(Key(k,0,0));for(int i=keys.Length-1;i>=0;i--)a.Add(Key(keys[i],0,2));Send(a.ToArray());}
}
'@
  $null=[DoryComputerNative]::SetProcessDPIAware()
  [DoryComputerNative]::Configure($env:DORY_COMPUTER_PRIVATE_TEST_DESKTOP)
  function WindowInfo([IntPtr]$h) {
    if($h -eq [IntPtr]::Zero -or -not [DoryComputerNative]::IsWindow($h)){throw 'No interactive window is available.'}
    $pidValue=[DoryComputerNative]::Pid($h)
    $born=''
    try{$born=(Get-Process -Id $pidValue -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString()}catch{throw 'Process creation identity is unavailable.'}
    [pscustomobject]@{id=$h.ToInt64().ToString();pid=$pidValue;started=$born;title=[DoryComputerNative]::Title($h)}
  }
  function WindowBounds([IntPtr]$h) {
    $r=New-Object DoryComputerNative+RECT
    if(-not [DoryComputerNative]::GetWindowRect($h,[ref]$r)){throw 'Cannot read the window bounds.'}
    $x=[Math]::Max($r.Left,[DoryComputerNative]::GetSystemMetrics(76));$y=[Math]::Max($r.Top,[DoryComputerNative]::GetSystemMetrics(77))
    $right=[Math]::Min($r.Right,[DoryComputerNative]::GetSystemMetrics(76)+[DoryComputerNative]::GetSystemMetrics(78));$bottom=[Math]::Min($r.Bottom,[DoryComputerNative]::GetSystemMetrics(77)+[DoryComputerNative]::GetSystemMetrics(79))
    if($right -le $x -or $bottom -le $y){throw 'Window is not visible on the desktop.'}
    [pscustomobject]@{x=$x;y=$y;width=$right-$x;height=$bottom-$y}
  }
  function SameWindow($old,$now) {return $old.id -eq $now.id -and $old.pid -eq $now.pid -and $old.started -eq $now.started -and $old.title -eq $now.title}
  function AssertWindow([IntPtr]$h,$expected,$expectedBounds) {
    [DoryComputerNative]::SameDesktop($h)
    if(-not (SameWindow $expected (WindowInfo $h))){throw 'The observed window identity changed. No requested action was sent.'}
    if($expectedBounds){$b=WindowBounds $h;foreach($k in @('x','y','width','height')){if($expectedBounds.$k -ne $b.$k){throw 'The observed window moved or resized. No requested action was sent.'}}}
  }
  function FocusInfo {
    try{return (ControlIdentity ([System.Windows.Automation.AutomationElement]::FocusedElement))}catch{return $null}
  }
  function ControlIdentity($element) {
    $v=$element.Current;$b=$v.BoundingRectangle
    return [pscustomobject]@{runtime_id=($element.GetRuntimeId() -join ',');pid=$v.ProcessId;name=([string]$v.Name);type=$v.ControlType.ProgrammaticName.Replace('ControlType.','');automation_id=([string]$v.AutomationId);class_name=([string]$v.ClassName);password=$v.IsPassword;x=[int]$b.X;y=[int]$b.Y;width=[int]$b.Width;height=[int]$b.Height}
  }
  function FindObservedControl([IntPtr]$h,$expected) {
    if(-not $expected.runtime_id){throw 'A grounded UIAutomation control identity is required.'}
    $queue=[Collections.Generic.Queue[object]]::new();$queue.Enqueue([System.Windows.Automation.AutomationElement]::FromHandle($h));$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker;$visited=0
    while($queue.Count -gt 0 -and $visited -lt 400){
      $e=$queue.Dequeue();$visited++
      if(($e.GetRuntimeId() -join ',') -ceq $expected.runtime_id){
        $now=ControlIdentity $e
        foreach($k in @('runtime_id','pid','name','type','automation_id','class_name','x','y','width','height')){if([string]$expected.$k -cne [string]$now.$k){throw 'The observed control changed. No requested action was sent.'}}
        if(-not $e.Current.IsEnabled -or $e.Current.IsOffscreen){throw 'The observed control is unavailable or disabled.'}
        return $e
      }
      $child=$walker.GetFirstChild($e);while($child -and $queue.Count -lt 400){$queue.Enqueue($child);$child=$walker.GetNextSibling($child)}
    }
    throw 'The observed control no longer exists. No requested action was sent.'
  }
  function CheckFocusState([IntPtr]$target,$expected,$geometry,[uint32]$inputTick,[IntPtr]$originalForeground) {
    CheckCancelled;AssertWindow $target $expected $geometry
    if([DoryComputerNative]::InputTick() -ne $inputTick -or [DoryComputerNative]::AnyKeyDown()){throw 'User input changed during focus. No requested input was sent.'}
    $now=[DoryComputerNative]::GetForegroundWindow();if($now -ne $originalForeground -and $now -ne $target){throw 'Foreground changed during focus. No requested input was sent.'}
  }
  function FocusTarget([IntPtr]$target,$expected,$geometry,[uint32]$inputTick) {
    [DoryComputerNative]::Interactive();$originalForeground=[DoryComputerNative]::GetForegroundWindow()
    CheckFocusState $target $expected $geometry $inputTick $originalForeground
    if($originalForeground -eq $target){return 'already_foreground'}
    for($attempt=0;$attempt -lt 2;$attempt++){
      CheckFocusState $target $expected $geometry $inputTick $originalForeground
      $null=[DoryComputerNative]::SetForegroundWindow($target);Start-Sleep -Milliseconds 50
      CheckFocusState $target $expected $geometry $inputTick $originalForeground
      if([DoryComputerNative]::GetForegroundWindow() -eq $target){return 'set_foreground'}
      try{$targetElement=[System.Windows.Automation.AutomationElement]::FromHandle($target);CheckFocusState $target $expected $geometry $inputTick $originalForeground;$targetElement.SetFocus()}catch{}
      Start-Sleep -Milliseconds 50
      CheckFocusState $target $expected $geometry $inputTick $originalForeground
      if([DoryComputerNative]::GetForegroundWindow() -eq $target){return 'uia'}
    }
    CheckFocusState $target $expected $geometry $inputTick $originalForeground
    $attachedResult=[DoryComputerNative]::AttachedFocus($target,[uint32]$expected.pid,[string]$expected.started,[string]$expected.title,$inputTick)
    CheckFocusState $target $expected $geometry $inputTick $originalForeground
    if($attachedResult){return 'attached_threads'}
    return 'denied'
  }
  if($q.action -eq 'key_state') {
    [pscustomobject]@{ok=$true;held=@([DoryComputerNative]::HeldKeys())}|ConvertTo-Json -Depth 3 -Compress;exit 0
  }
  if($q.action -eq 'desktop_state') {
    [pscustomobject]@{ok=$true;desktop=[DoryComputerNative]::CurrentDesktop();input_desktop=[DoryComputerNative]::InputDesktop();private_test=[DoryComputerNative]::PrivateTest;global_input_disabled=[DoryComputerNative]::PrivateTest}|ConvertTo-Json -Compress;exit 0
  }
  if($q.action -eq 'private_guard_probe'){
    if(-not [DoryComputerNative]::PrivateTest){throw 'Guard probe requires an isolated private test desktop.'}
    $focusBlocked=$false;$inputBlocked=$false
    try{$null=[DoryComputerNative]::SetForegroundWindow([IntPtr]::Zero)}catch{$focusBlocked=$true}
    try{[DoryComputerNative]::Text('test')}catch{$inputBlocked=$true}
    [pscustomobject]@{ok=$true;focus_blocked=$focusBlocked;send_blocked=$inputBlocked;send_input_calls=[DoryComputerNative]::SendInputCalls}|ConvertTo-Json -Compress;exit 0
  }
  if($q.action -eq 'windows') {
    $items=@();foreach($h in [DoryComputerNative]::Windows()){try{$items+=WindowInfo $h}catch{}}
    [pscustomobject]@{ok=$true;windows=$items}|ConvertTo-Json -Depth 4 -Compress;exit 0
  }
  if($q.action -in @('invoke','set_value')){
    $h=[IntPtr]::new([long]$q.expected.id);AssertWindow $h $q.expected $q.bounds
    $element=FindObservedControl $h $q.target_control;$pattern=$null
    if($q.action -eq 'invoke'){
      if(-not $element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){throw 'This observed control has no Invoke pattern.'}
      CheckCancelled;AssertWindow $h $q.expected $q.bounds;$null=FindObservedControl $h $q.target_control
      $pattern.Invoke();$method='uia_invoke'
    }else{
      if($element.Current.IsPassword){throw 'Password fields cannot use replacement-value actions.'}
      if(-not $element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$pattern) -or $pattern.Current.IsReadOnly){throw 'This observed control has no writable Value pattern.'}
      CheckCancelled;AssertWindow $h $q.expected $q.bounds;$null=FindObservedControl $h $q.target_control
      $pattern.SetValue([string]$q.text);$method='uia_set_value'
    }
    $after=$null;try{$after=WindowInfo $h}catch{}
    [pscustomobject]@{ok=$true;method=$method;observation_target=$after}|ConvertTo-Json -Depth 5 -Compress;exit 0
  }
  if($q.action -eq 'focus') {
    [DoryComputerNative]::Interactive()
    $h=[IntPtr]::new([long]$q.target.id);$before=WindowInfo $h
    if(-not (SameWindow $q.target $before)){throw 'The target window changed. List windows again.'}
    [DoryComputerNative]::IdleKeys()
    CheckCancelled
    $inputTick=[DoryComputerNative]::InputTick()
    $restoreForeground=[DoryComputerNative]::GetForegroundWindow()
    CheckFocusState $h $q.target $null $inputTick $restoreForeground
    if([DoryComputerNative]::IsIconic($h)){$null=[DoryComputerNative]::ShowWindow($h,9)}
    CheckFocusState $h $q.target $null $inputTick $restoreForeground
    $focusMethod=FocusTarget $h $q.target (WindowBounds $h) $inputTick
    if([DoryComputerNative]::GetForegroundWindow() -ne $h){throw 'Windows did not permit focus. Select the window, then observe again.'}
    if(-not (SameWindow $q.target (WindowInfo $h))){throw 'The target window changed during focus. List windows again.'}
    [pscustomobject]@{ok=$true;window=(WindowInfo $h);focus_method=$focusMethod}|ConvertTo-Json -Depth 4 -Compress;exit 0
  }
  if($q.action -ne 'observe' -and $q.restore_target -eq $true){
    [DoryComputerNative]::Interactive()
    $target=[IntPtr]::new([long]$q.expected.id)
    if(-not (SameWindow $q.expected (WindowInfo $target))){throw 'The approved target window changed. No input was sent. Observe again.'}
    [DoryComputerNative]::IdleKeys()
    CheckCancelled
    $inputTick=[DoryComputerNative]::InputTick()
    $restoreForeground=[DoryComputerNative]::GetForegroundWindow()
    CheckFocusState $target $q.expected $null $inputTick $restoreForeground
    if([DoryComputerNative]::IsIconic($target)){$null=[DoryComputerNative]::ShowWindow($target,9)}
    CheckFocusState $target $q.expected $q.bounds $inputTick $restoreForeground
    $targetBounds=WindowBounds $target
    foreach($k in @('x','y','width','height')){if($q.bounds.$k -ne $targetBounds.$k){throw 'The approved target moved or resized. No input was sent. Observe again.'}}
    $focusMethod=FocusTarget $target $q.expected $q.bounds $inputTick
    if([DoryComputerNative]::GetForegroundWindow() -ne $target){throw 'Windows did not permit restoring the approved target. No input was sent. Select it and observe again.'}
  }
  if($q.action -eq 'observe' -and $q.target){$h=[IntPtr]::new([long]$q.target.id);AssertWindow $h $q.target $null}
  else{if([DoryComputerNative]::PrivateTest){throw 'Private tests require an explicit observed target; active-desktop reads and input are disabled.'};$h=[DoryComputerNative]::GetForegroundWindow()}
  $window=WindowInfo $h;$bounds=WindowBounds $h;$foreground=(-not [DoryComputerNative]::PrivateTest -and [DoryComputerNative]::GetForegroundWindow() -eq $h)
  if($q.action -ne 'observe') {
    if(-not (SameWindow $q.expected $window)){throw 'The foreground window changed. No input was sent. Observe again.'}
    foreach($k in @('x','y','width','height')){if($q.bounds.$k -ne $bounds.$k){throw 'Window moved or resized. No input was sent. Observe again.'}}
    if($q.action -in @('type','key') -and $q.focus.runtime_id){
      $null=FindObservedControl $h $q.focus
      $focusedNow=FocusInfo
      if($q.focus.runtime_id -ne $focusedNow.runtime_id -or $q.focus.pid -ne $focusedNow.pid){
        $restoreControl=FindObservedControl $h $q.focus;CheckCancelled;AssertWindow $h $q.expected $q.bounds
        if([DoryComputerNative]::InputTick() -ne $inputTick -or [DoryComputerNative]::AnyKeyDown() -or [DoryComputerNative]::GetForegroundWindow() -ne $h){throw 'Input or foreground changed before control focus. No requested input was sent.'}
        $restoreControl.SetFocus();$focusedNow=FocusInfo
        if([DoryComputerNative]::InputTick() -ne $inputTick -or [DoryComputerNative]::AnyKeyDown() -or [DoryComputerNative]::GetForegroundWindow() -ne $h){throw 'Input or foreground changed during control focus. No requested input was sent.'}
      }
      if($q.focus.runtime_id -ne $focusedNow.runtime_id -or $q.focus.pid -ne $focusedNow.pid){throw 'The observed focused control could not be restored. No input was sent.'}
    }
    [DoryComputerNative]::IdleKeys()
    if($q.action -in @('click','scroll')){
      if($q.x -lt $bounds.x -or $q.y -lt $bounds.y -or $q.x -ge $bounds.x+$bounds.width -or $q.y -ge $bounds.y+$bounds.height){throw 'Input coordinates are outside the observed window.'}
    }
    CheckCancelled
    AssertWindow $h $q.expected $q.bounds
    if($q.target_control){$null=FindObservedControl $h $q.target_control}
    if($q.action -in @('type','key') -and $q.focus.runtime_id){$null=FindObservedControl $h $q.focus;$finalFocus=FocusInfo;if($q.focus.runtime_id -ne $finalFocus.runtime_id -or $q.focus.pid -ne $finalFocus.pid){throw 'Focused control changed before input. No requested input was sent.'}}
    if($q.action -in @('click','scroll') -and -not [DoryComputerNative]::PointOnWindow($h,[int]$q.x,[int]$q.y)){throw 'Another window covers the requested point. No requested input was sent.'}
    [DoryComputerNative]::ArmInput($h,$inputTick)
    switch($q.action){
      'click'{[DoryComputerNative]::Click([int]$q.x,[int]$q.y,[string]$q.button)}
      'type'{[DoryComputerNative]::Text([string]$q.text)}
      'scroll'{[DoryComputerNative]::Scroll([int]$q.x,[int]$q.y,[string]$q.direction,[int]$q.amount)}
      'key'{
        $map=@{CTRL=17;ALT=18;SHIFT=16;WIN=91;ENTER=13;TAB=9;ESC=27;BACKSPACE=8;DELETE=46;HOME=36;END=35;PAGEUP=33;PAGEDOWN=34;LEFT=37;RIGHT=39;UP=38;DOWN=40;SPACE=32}
        $codes=@();foreach($key in $q.keys){if($map.ContainsKey($key)){$codes+=[UInt16]$map[$key]}elseif($key -match '^[A-Z0-9]$'){$codes+=[UInt16][char]$key}elseif($key -match '^F([1-9]|1[0-2])$'){$codes+=[UInt16](111+[int]$Matches[1])}else{throw 'Unsupported key.'}}
        [DoryComputerNative]::Chord([UInt16[]]$codes)
      }
      default{throw 'Unknown computer action.'}
    }
    [pscustomobject]@{ok=$true;window=$window;focus_method=$focusMethod}|ConvertTo-Json -Depth 4 -Compress;exit 0
  }
  $focus=$null;if($foreground){$focus=FocusInfo}
  $controls=[Collections.Generic.List[object]]::new()
  try {
    $root=[System.Windows.Automation.AutomationElement]::FromHandle($h)
    $walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker
    $queue=[Collections.Generic.Queue[object]]::new();$queue.Enqueue($root);$visited=0
    while($queue.Count -gt 0 -and $visited -lt 180 -and $controls.Count -lt 24){
      $parent=$queue.Dequeue();$child=$walker.GetFirstChild($parent)
      while($child -and $visited -lt 180 -and $controls.Count -lt 24){
        $visited++;$v=$child.Current;$r=$v.BoundingRectangle
        if(-not $v.IsOffscreen -and $r.Width -gt 0 -and $r.Height -gt 0){
          $name=$v.Name;if($name.Length -gt 90){$name=$name.Substring(0,90)};$actions=@();$pattern=$null
          try{if($child.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){$actions+='invoke'}}catch{}
          $pattern=$null
          try{if(-not $v.IsPassword -and $child.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$pattern) -and -not $pattern.Current.IsReadOnly){$actions+='replace_value'}}catch{}
          if($name -or $actions.Count -gt 0){$displayName=$name;if(-not $displayName){$displayName='Unnamed '+$v.ControlType.ProgrammaticName.Replace('ControlType.','')};$controls.Add([pscustomobject]@{name=$displayName;type=$v.ControlType.ProgrammaticName.Replace('ControlType.','');enabled=$v.IsEnabled;password=$v.IsPassword;focused=$v.HasKeyboardFocus;x=[int]$r.X;y=[int]$r.Y;width=[int]$r.Width;height=[int]$r.Height;identity=(ControlIdentity $child);actions=[string[]]$actions})}
        }
        $queue.Enqueue($child);$child=$walker.GetNextSibling($child)
      }
    }
  }catch{}
  $ocr='';$ocrStatus='unavailable';$preview=$null;$bitmap=$null
  if($foreground){
  try {
    $bitmap=[Drawing.Bitmap]::new($bounds.width,$bounds.height)
    $g=[Drawing.Graphics]::FromImage($bitmap)
    try{$g.CopyFromScreen($bounds.x,$bounds.y,0,0,$bitmap.Size,[Drawing.CopyPixelOperation]::SourceCopy)}finally{$g.Dispose()}
    $scale=[Math]::Min(1.0,2048.0/[Math]::Max($bitmap.Width,$bitmap.Height))
    $ocrBitmap=$bitmap
    if($scale -lt 1){$ocrBitmap=[Drawing.Bitmap]::new($bitmap,[int]($bitmap.Width*$scale),[int]($bitmap.Height*$scale))}
    try {
      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
      $null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
      $null=[Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
      $null=[Windows.Storage.Streams.DataWriter,Windows.Storage.Streams,ContentType=WindowsRuntime]
      $asTask=@([System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'})[0]
      function AwaitResult($op,[type]$type){$task=$asTask.MakeGenericMethod($type).Invoke($null,@($op));if(-not $task.Wait(4000)){throw 'OCR timed out.'};return $task.Result}
      $png=[IO.MemoryStream]::new();$ocrBitmap.Save($png,[Drawing.Imaging.ImageFormat]::Png)
      $stream=[Windows.Storage.Streams.InMemoryRandomAccessStream]::new();$writer=[Windows.Storage.Streams.DataWriter]::new($stream.GetOutputStreamAt(0));$writer.WriteBytes($png.ToArray())
      $null=AwaitResult ($writer.StoreAsync()) ([uint32]);$null=$writer.DetachStream();$writer.Dispose();$stream.Seek(0)
      $decoder=AwaitResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $software=AwaitResult ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $ocrEngine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      if(-not $ocrEngine){throw 'No Windows OCR language is installed.'}
      $result=AwaitResult ($ocrEngine.RecognizeAsync($software)) ([Windows.Media.Ocr.OcrResult])
      $ocr=$result.Text;$ocrStatus='available'
      foreach($line in $result.Lines){
        if($controls.Count -ge 24){break};$words=@($line.Words);if($words.Count -eq 0){continue}
        $left=($words|ForEach-Object{$_.BoundingRect.X}|Measure-Object -Minimum).Minimum;$top=($words|ForEach-Object{$_.BoundingRect.Y}|Measure-Object -Minimum).Minimum
        $right=($words|ForEach-Object{$_.BoundingRect.X+$_.BoundingRect.Width}|Measure-Object -Maximum).Maximum;$bottom=($words|ForEach-Object{$_.BoundingRect.Y+$_.BoundingRect.Height}|Measure-Object -Maximum).Maximum
        $name=$line.Text;if($name.Length -gt 90){$name=$name.Substring(0,90)}
        $controls.Add([pscustomobject]@{name=$name;type='OCR text';enabled=$true;password=$false;x=[int]($bounds.x+$left/$scale);y=[int]($bounds.y+$top/$scale);width=[int](($right-$left)/$scale);height=[int](($bottom-$top)/$scale)})
      }
      $software.Dispose();$stream.Dispose();$png.Dispose()
    }catch{$ocrStatus='unavailable'}finally{if($ocrBitmap -ne $bitmap){$ocrBitmap.Dispose()}}
    $s=[Math]::Min(1.0,1200.0/[Math]::Max($bitmap.Width,$bitmap.Height));$thumb=[Drawing.Bitmap]::new($bitmap,[int]($bitmap.Width*$s),[int]($bitmap.Height*$s));$jpg=[IO.MemoryStream]::new()
    try{$thumb.Save($jpg,[Drawing.Imaging.ImageFormat]::Jpeg);$preview=[pscustomobject]@{base64=[Convert]::ToBase64String($jpg.ToArray());width=$thumb.Width;height=$thumb.Height}}finally{$thumb.Dispose();$jpg.Dispose()}
  }catch{$ocrStatus='unavailable'}finally{if($bitmap){$bitmap.Dispose()}}
  }else{$ocrStatus='not_foreground'}
  if($foreground -and -not (SameWindow $window (WindowInfo ([DoryComputerNative]::GetForegroundWindow())))){throw 'The foreground window changed during observation. Observe again.'}
  AssertWindow $h $window $bounds
  if($ocr.Length -gt 1600){$ocr=$ocr.Substring(0,1600)}
  [pscustomobject]@{ok=$true;window=$window;bounds=$bounds;focus=$focus;foreground=$foreground;controls=@($controls.ToArray());ocr=$ocr;ocr_status=$ocrStatus;preview=$preview}|ConvertTo-Json -Depth 8 -Compress
} catch {
  [pscustomobject]@{ok=$false;error=([string]$_.Exception.Message).Substring(0,[Math]::Min(230,([string]$_.Exception.Message).Length))}|ConvertTo-Json -Compress
}
