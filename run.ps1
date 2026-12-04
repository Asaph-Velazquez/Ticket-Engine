param(
    # No reconstruye las imágenes (arranque más rápido si ya se construyeron antes).
    [switch]$NoBuild,
    # Sigue los logs de los servicios principales al terminar de levantar.
    [switch]$Logs,
    # Detiene y elimina los contenedores del sistema (los volúmenes y datos se conservan).
    [switch]$Down,
    # No imprime contraseñas ni tokens; solo dice en qué archivo está cada uno.
    [switch]$SinCredenciales,
    # Modo anterior: levanta solo Ticket Engine (M4). Con -Neon usa la base compartida de .env.
    [switch]$SoloM4,
    [switch]$Neon
)

# Levanta el sistema de boletaje completo (Módulos 1 a 6 + gateway) con Docker y muestra
# las direcciones y las credenciales de prueba. Solo requiere Docker Desktop.
#
#   .\run.ps1                    construye, levanta y muestra credenciales
#   .\run.ps1 -NoBuild           levanta sin reconstruir
#   .\run.ps1 -Down              apaga todo
#   .\run.ps1 -SinCredenciales   no imprime contraseñas en pantalla
#
# Las credenciales son SOLO de este entorno local: se generan al azar en .secrets/ (ignorado por git).

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

if ($Neon -and -not $SoloM4) { throw '-Neon solo aplica con -SoloM4 (la base de Neon es la de M4).' }

$compose = if ($SoloM4) {
    if ($Neon) { @('-f', 'docker-compose.yml', '-f', 'docker-compose.neon.yml') } else { @() }
} else {
    @('-f', 'docker-compose.yml', '-f', 'docker-compose.sistema.yml')
}

function Invoke-Compose {
    param([string[]]$Arguments)
    & docker compose @compose @Arguments
    if ($LASTEXITCODE -ne 0) { throw "docker compose terminó con código $LASTEXITCODE" }
}

function Read-Secret([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    return (Get-Content -LiteralPath $Path -Raw).Trim()
}

function Show-Credential([string]$Label, [string]$User, [string]$SecretPath) {
    $value = Read-Secret $SecretPath
    $secret = if (-not $value) { "(no existe $SecretPath)" }
              elseif ($SinCredenciales) { "ver $SecretPath" }
              else { $value }
    if ($User) {
        Write-Host ("  {0,-26}" -f $Label) -NoNewline
        Write-Host "$User" -ForegroundColor Yellow -NoNewline
        Write-Host '  /  ' -NoNewline
        Write-Host $secret -ForegroundColor Yellow
    } else {
        Write-Host ("  {0,-26}" -f $Label) -NoNewline
        Write-Host $secret -ForegroundColor Yellow
    }
}

function New-DemoPassword {
    $bytes = New-Object byte[] 18
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $b64 = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', 'x').Replace('/', 'y')
    return "Demo-$b64-7k"
}

# Crea (una sola vez) las cuentas de prueba de comprador y de personal de puerta en M1.
function Initialize-DemoAccounts {
    $m1 = 'http://localhost:8000'
    $adminPassword = Read-Secret '.secrets/sistema/m1-admin-password'
    if (-not $adminPassword) { Write-Warning 'No se encontró la contraseña del administrador de M1; no se crearon cuentas de prueba.'; return }

    $accounts = @(
        @{ Email = 'comprador.demo@example.com'; Nombre = 'Comprador de prueba'; Role = 'buyer'; File = '.secrets/sistema/demo-comprador-password' },
        @{ Email = 'puerta.demo@example.com';    Nombre = 'Personal de puerta';  Role = 'staff'; File = '.secrets/sistema/demo-puerta-password' }
    )
    $pending = @($accounts | Where-Object { -not (Test-Path -LiteralPath $_.File) })
    if ($pending.Count -eq 0) { return }

    try {
        $login = Invoke-RestMethod -Method Post -Uri "$m1/auth/login" -ContentType 'application/json' `
            -Body (@{ email = 'admin@example.com'; password = $adminPassword } | ConvertTo-Json)
    } catch {
        Write-Warning "No se pudo entrar a M1 como administrador para crear las cuentas de prueba: $($_.Exception.Message)"
        return
    }
    $headers = @{ Authorization = "Bearer $($login.access_token)" }

    foreach ($a in $pending) {
        $password = New-DemoPassword
        # Se guarda antes de crearla para no perderla si algo se interrumpe.
        [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot $a.File), $password)
        try {
            Invoke-RestMethod -Method Post -Uri "$m1/admin/users" -Headers $headers -ContentType 'application/json' `
                -Body (@{ email = $a.Email; nombre = $a.Nombre; password = $password; role = $a.Role } | ConvertTo-Json) | Out-Null
            Write-Host "  Cuenta de prueba creada: $($a.Email)" -ForegroundColor DarkGray
        } catch {
            Remove-Item -LiteralPath $a.File -ErrorAction SilentlyContinue
            $status = try { [int]$_.Exception.Response.StatusCode } catch { 0 }
            if ($status -eq 409) {
                Write-Warning "$($a.Email) ya existía en M1 pero falta su archivo de contraseña. Créala con otro correo desde /admin/eventos#usuarios."
            } else {
                Write-Warning "No se pudo crear $($a.Email): $($_.Exception.Message)"
            }
        }
    }
    try {
        Invoke-RestMethod -Method Post -Uri "$m1/auth/logout" -Headers $headers -ContentType 'application/json' `
            -Body (@{ refresh_token = $login.refresh_token } | ConvertTo-Json) | Out-Null
    } catch { }
}

# ---------------- Apagar ----------------
if ($Down) {
    Invoke-Compose @('down')
    Write-Host 'Sistema detenido. Los datos se conservan en los volúmenes de Docker.' -ForegroundColor Green
    exit 0
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw 'Docker no está disponible en PATH. Instala Docker Desktop y vuelve a ejecutar este script.'
}
& docker info *> $null
if ($LASTEXITCODE -ne 0) { throw 'Docker Desktop no está corriendo. Ábrelo, espera a que diga "Engine running" y vuelve a ejecutar este script.' }

# ---------------- Solo M4 (modo anterior) ----------------
if ($SoloM4) {
    if ($Neon -and -not (Test-Path -LiteralPath '.env')) {
        throw 'Falta .env. Copia .env.example a .env y pega las cadenas de Neon de m4_owner y m4_app.'
    }
    Write-Host 'Inicializando secretos de M4...' -ForegroundColor Cyan
    Invoke-Compose @('--profile', 'tools', 'run', '--rm', 'secrets-init')
    $upArgs = @('up', '-d', '--wait')
    if (-not $NoBuild) { $upArgs += '--build' }
    $upArgs += if ($Neon) { @('migrate', 'app', 'web') } else { @('db', 'migrate', 'app', 'web') }
    Write-Host 'Construyendo y levantando Ticket Engine (M4)...' -ForegroundColor Cyan
    Invoke-Compose $upArgs
    Write-Host ''
    Write-Host 'Ticket Engine (M4) disponible:' -ForegroundColor Green
    Write-Host '  Panel web: http://localhost:8085'
    Write-Host '  API:       http://localhost:8084/actuator/health'
    Write-Host ''
    Show-Credential 'Token del panel M4' '' '.secrets/admin-token'
    if ($Logs) { Invoke-Compose @('logs', '-f', 'app', 'web') }
    exit 0
}

# ---------------- Sistema completo ----------------
Write-Host 'Inicializando secretos de M4 y del sistema...' -ForegroundColor Cyan
Invoke-Compose @('--profile', 'tools', 'run', '--build', '--rm', 'secrets-init')
Invoke-Compose @('--profile', 'tools', 'run', '--rm', 'sistema-secrets')

$upArgs = @('up', '-d', '--wait')
if (-not $NoBuild) { $upArgs += '--build' }
$upArgs += @('db', 'migrate', 'app', 'web', 'm1-db', 'm1-redis', 'm1-migrate', 'm1-auth', 'm4-pki-enroll',
             'm2-redis', 'm2-catalog', 'm3-pagos', 'm6-db', 'm6-validator', 'gateway')

Write-Host 'Construyendo y levantando los 6 módulos (la primera vez tarda varios minutos)...' -ForegroundColor Cyan
Invoke-Compose $upArgs

Write-Host 'Preparando cuentas de prueba...' -ForegroundColor Cyan
Initialize-DemoAccounts

$port = if ($env:SISTEMA_PORT) { $env:SISTEMA_PORT } else { '8088' }
Write-Host ''
Write-Host '==================  SISTEMA LISTO  ==================' -ForegroundColor Green
Write-Host ''
Write-Host 'Direcciones' -ForegroundColor Cyan
Write-Host "  Inicio (cartelera)        http://localhost:$port/"
Write-Host "  Administración            http://localhost:$port/admin/eventos   (eventos, usuarios, escáneres, certificados)"
Write-Host "  Wallet (M5)               http://localhost:$port/wallet/"
Write-Host '  Validador en puerta (M6)  http://localhost:4000'
Write-Host '  Panel M1 independiente    http://localhost:8000/ui/'
Write-Host '  Panel M4 (Ticket Engine)  http://localhost:8085'
Write-Host ''
Write-Host 'Credenciales (solo para este entorno local)' -ForegroundColor Cyan
Show-Credential 'Administrador' 'admin@example.com' '.secrets/sistema/m1-admin-password'
Show-Credential 'Comprador (compra/Wallet)' 'comprador.demo@example.com' '.secrets/sistema/demo-comprador-password'
Show-Credential 'Puerta (validador M6)' 'puerta.demo@example.com' '.secrets/sistema/demo-puerta-password'
Show-Credential 'Token del panel M4' '' '.secrets/admin-token'
Write-Host ''
Write-Host 'Recorrido: elige un evento en el inicio, compra con la cuenta de comprador (pago simulado),'
Write-Host 'abre la Wallet con la misma cuenta y valida el QR en el validador con la cuenta de puerta.'
Write-Host 'Para apagar: .\run.ps1 -Down' -ForegroundColor DarkGray

if ($Logs) { Invoke-Compose @('logs', '-f', 'app', 'm1-auth', 'm2-catalog', 'm3-pagos', 'm6-validator', 'gateway') }
