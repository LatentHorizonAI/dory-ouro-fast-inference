param(
  [string]$Arch = 'sm_75',
  [string]$OutName = 'ouro_cuda_v9.dll',
  [string]$Nvcc = 'nvcc',
  [string]$Vcvars = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'dory-chat\native\ouro_cuda.cu'
$out = Join-Path $root "dory-chat\native\$OutName"
if (Test-Path $Vcvars) {
  cmd.exe /c "`"$Vcvars`" && `"$Nvcc`" -O3 -arch=$Arch --shared -Xcompiler `"/O2 /openmp /arch:AVX2 /MD`" `"$src`" -o `"$out`""
} else {
  & $Nvcc -O3 "-arch=$Arch" --shared -Xcompiler "/O2 /openmp /arch:AVX2 /MD" $src -o $out
}
if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE" }
Write-Host "Built $out"
