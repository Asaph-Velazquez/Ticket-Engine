param(
    [switch]$NoBuild,
    [switch]$Logs,
    [switch]$Down,
    # Prueba extremo a extremo: compra con la pasarela simulada, Wallet y validación en puerta.
    [switch]$Smoke
)

# Sistema integrado: Módulos 1 a 6.
# Solo requiere Docker Desktop; no instala nada en el host.

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$compose = @('-f', 'docker-compose.yml', '-f', 'docker-compose.sistema.yml')

function Invoke-Compose {
    param([string[]]$Arguments)
    & docker compose @compose @Arguments
    if ($LASTEXITCODE -ne 0) { throw "docker compose terminó con código $LASTEXITCODE" }
}

if ($Down) {
    Invoke-Compose @('down')
    exit 0
}

if (-not $Smoke) {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        throw 'Docker no está disponible en PATH. Instala Docker Desktop y vuelve a ejecutar este script.'
    }

    Write-Host 'Inicializando secretos de M4 y del sistema...' -ForegroundColor Cyan
    Invoke-Compose @('--profile', 'tools', 'run', '--build', '--rm', 'secrets-init')
    Invoke-Compose @('--profile', 'tools', 'run', '--rm', 'sistema-secrets')

    $upArgs = @('up', '-d', '--wait')
    if (-not $NoBuild) { $upArgs += '--build' }
    $upArgs += @('db', 'migrate', 'app', 'web', 'm1-db', 'm1-redis', 'm1-migrate', 'm1-auth', 'm4-pki-enroll', 'm2-redis', 'm2-catalog',
                 'm3-pagos', 'm6-db', 'm6-validator', 'gateway')

    Write-Host 'Construyendo y levantando el sistema integrado (la primera vez tarda varios minutos)...' -ForegroundColor Cyan
    Invoke-Compose $upArgs

    $port = if ($env:SISTEMA_PORT) { $env:SISTEMA_PORT } else { '8088' }
    Write-Host ''
    Write-Host 'Sistema integrado disponible:' -ForegroundColor Green
    Write-Host "  Portada:           http://localhost:$port"
    Write-Host "  Checkout (M3):     http://localhost:$port/checkout"
    Write-Host "  Wallet (M5):       http://localhost:$port/wallet/"
    Write-Host '  Validador (M6):    http://localhost:4000'
    Write-Host '  Admin M1:          http://localhost:8000/ui/  (admin@example.com / .secrets/sistema/m1-admin-password)'
    Write-Host '  Panel M4:          http://localhost:8085      (.secrets/admin-token)'

    if ($Logs) { Invoke-Compose @('logs', '-f', 'app', 'm1-auth', 'm3-pagos', 'm6-validator', 'gateway') }
    exit 0
}

# ---------------- Prueba extremo a extremo ----------------
Write-Host 'Ejecutando la prueba extremo a extremo dentro de Docker...' -ForegroundColor Cyan
$net = (& docker network ls --filter 'name=ticket-engine-integration' --format '{{.Name}}' | Select-Object -First 1)
if (-not $net) { throw 'El sistema no está levantado. Ejecuta primero .\sistema.ps1' }
& docker run --rm --network $net -v "${PSScriptRoot}/integracion/scripts:/e2e:ro" `
    -v "${PSScriptRoot}/.secrets/sistema/m1-admin-password:/secrets/m1-admin-password:ro" `
    node:22-alpine node /e2e/smoke.mjs
if ($LASTEXITCODE -ne 0) { throw "La prueba extremo a extremo falló (código $LASTEXITCODE)" }
