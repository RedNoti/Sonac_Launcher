$ErrorActionPreference = 'Stop'
$installer = New-Object -ComObject WindowsInstaller.Installer
$database = $installer.OpenDatabase($env:SONAC_INSTALLER_FILE, 0)
$view = $database.OpenView('SELECT `Property`, `Value` FROM `Property`')
$view.Execute()
$properties = @{}
while ($record = $view.Fetch()) {
  $properties[$record.StringData(1)] = $record.StringData(2)
}
$view.Close()
$properties | ConvertTo-Json -Compress
