# RigRun Test VM — Fresh Windows 11 laptop simulation
# Run after Win11 ISO is downloaded to C:\VMs\ISOs\Win11.iso

$VMName = "rigrun-test"
$ISOPath = "C:\VMs\ISOs\Win11.iso"
$VHDPath = "C:\VMs\rigrun-test.vhdx"
$VMPath = "C:\VMs"
$RAM = 8GB
$CPUs = 4
$DiskSize = 80GB
$SwitchName = "Default Switch"

# Validate ISO exists
if (!(Test-Path $ISOPath)) {
    Write-Error "ISO not found at $ISOPath — download it first via Media Creation Tool"
    exit 1
}

# Remove existing VM if present
$existing = Get-VM -Name $VMName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "Removing existing VM '$VMName'..."
    if ($existing.State -eq 'Running') { Stop-VM -Name $VMName -Force }
    Remove-VM -Name $VMName -Force
    if (Test-Path $VHDPath) { Remove-Item $VHDPath -Force }
}

Write-Host "Creating VM: $VMName"
Write-Host "  RAM: $($RAM/1GB)GB | CPUs: $CPUs | Disk: $($DiskSize/1GB)GB"
Write-Host "  Switch: $SwitchName"
Write-Host ""

# Create VM (Gen 2 for UEFI/Secure Boot — required by Win11)
New-VM -Name $VMName `
    -MemoryStartupBytes $RAM `
    -Generation 2 `
    -NewVHDPath $VHDPath `
    -NewVHDSizeBytes $DiskSize `
    -SwitchName $SwitchName `
    -Path $VMPath

# Configure
Set-VM -Name $VMName `
    -ProcessorCount $CPUs `
    -DynamicMemory `
    -MemoryMinimumBytes 4GB `
    -MemoryMaximumBytes 16GB `
    -CheckpointType Disabled

# Enable TPM (required by Win11)
Set-VMKeyProtector -VMName $VMName -NewLocalKeyProtector
Enable-VMTPM -VMName $VMName

# Disable Secure Boot for easier install (can re-enable after)
Set-VMFirmware -VMName $VMName -SecureBootTemplate "MicrosoftUEFICertificateAuthority"

# Mount ISO
Add-VMDvdDrive -VMName $VMName -Path $ISOPath

# Set boot order: DVD first, then HDD
$dvd = Get-VMDvdDrive -VMName $VMName
$hdd = Get-VMHardDiskDrive -VMName $VMName
Set-VMFirmware -VMName $VMName -BootOrder $dvd, $hdd

# Enable Enhanced Session Mode for clipboard/file sharing
Set-VM -Name $VMName -EnhancedSessionTransportType HvSocket

Write-Host ""
Write-Host "VM '$VMName' created successfully!"
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Start the VM:  Start-VM -Name $VMName"
Write-Host "  2. Connect:       vmconnect localhost $VMName"
Write-Host "  3. Install Windows 11 (click through setup)"
Write-Host "  4. Once desktop loads, copy RigRun installer into VM"
Write-Host "  5. Run the test checklist"
Write-Host ""
Write-Host "To copy files into the VM, use Enhanced Session Mode clipboard"
Write-Host "or create a shared folder after Windows is installed."
