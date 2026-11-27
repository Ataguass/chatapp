[CmdletBinding()]
param(
    [ValidateSet('3', '6', '10', 'multi', 'all')][string]$Stage = '3',
    [ValidateRange(10, 180)][int]$Seconds = 25,
    [string]$ResultsRoot = [IO.Path]::GetTempPath()
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$image = 'livekit/livekit-server@sha256:25cd902de7cacbd5f1f779f6a6ac1eae20ba8f56b0935934ce6b0ab80d1e3d20'
$client = 'sha256:84d6e14d2f16fbe11a1170105365cb2741e4c87ff1737a4ea3b79e7f3a396835'
$endpoint = if ($env:DOCKER_HOST) { $env:DOCKER_HOST } else {
    (docker context inspect (docker context show) --format '{{.Endpoints.docker.Host}}').Trim()
}
if ($endpoint -notmatch '^npipe:/{4}\./pipe/docker(?:DesktopLinuxEngine|_engine)$' -and $endpoint -ne 'unix:///var/run/docker.sock') {
    throw 'Use the local Linux Docker engine or Docker Desktop for this disposable fixture.'
}
docker image inspect $image $client --format '{{.Id}}' | Out-Null

$id = [guid]::NewGuid().ToString('N').Substring(0, 10)
$name = "chatapp-p5-sfu-$id"
$network = "$name-network"
$results = Join-Path $ResultsRoot $name
New-Item -ItemType Directory -Path $results | Out-Null
$runtime = Join-Path $results 'livekit.fixture.yaml'
$fixtureKey = "local_$id"
$fixtureSecret = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
$config = @"
port: 7880
keys:
  ${fixtureKey}: $fixtureSecret
rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: false
room:
  auto_create: false
  max_participants: 10
  empty_timeout: 25
  departure_timeout: 8
turn:
  enabled: false
prometheus:
  port: 6789
logging:
  level: warn
"@
[IO.File]::WriteAllText($runtime, $config.Replace([string][char]13, ''))

$common = @('--network', $network, '-e', 'LIVEKIT_URL=http://sfu:7880',
    '-e', "LIVEKIT_API_KEY=$fixtureKey", '-e', "LIVEKIT_API_SECRET=$fixtureSecret")
$containers = [System.Collections.Generic.List[string]]::new()

function Invoke-Room([string[]]$Command) {
    docker run --rm @common $client --quiet room @Command
}

function Get-Metrics([string]$Destination) {
    docker exec $name wget -q -T 3 -O - http://127.0.0.1:6789/metrics |
        Set-Content -Encoding utf8 -LiteralPath $Destination
}

function Invoke-Stage([string]$Label, [int]$Publishers, [int]$Subscribers, [int]$Rooms) {
    $prefix = Join-Path $results $Label
    Get-Metrics "$prefix.before.prom"
    $roomNames = @()
    $workloads = @()
    $create = @()
    for ($i = 1; $i -le $Rooms; $i++) {
        $room = "$name-$Label-$i"
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Invoke-Room @('create', '--empty-timeout', '25', '--departure-timeout', '8', $room) |
            Set-Content -Encoding utf8 -LiteralPath "$prefix.room-$i.txt"
        $create += [math]::Round($timer.Elapsed.TotalMilliseconds, 2)
        $roomNames += $room
    }
    for ($i = 0; $i -lt $Rooms; $i++) {
        $job = "$name-load-$Label-$i"
        docker run -d --name $job @common $client --quiet load-test --room $roomNames[$i] `
            --duration "${Seconds}s" --audio-publishers $Publishers --video-publishers $Publishers `
            --subscribers $Subscribers --video-codec vp8 --video-resolution medium --layout 3x3 `
            --num-per-second 10 | Out-Null
        $containers.Add($job)
        $workloads += $job
    }

    "Started $Label with $Publishers publishers and $Subscribers subscribers per room"
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds + 40)
    do {
        $samples = @(docker stats --no-stream --format '{{json .}}' $name $workloads)
        [ordered]@{ time = [DateTime]::UtcNow.ToString('o'); containers = @($samples | ConvertFrom-Json) } |
            ConvertTo-Json -Compress -Depth 4 | Add-Content -Encoding utf8 -LiteralPath "$prefix.samples.jsonl"
        $alive = (docker inspect --format '{{.State.Running}}' $workloads) -contains 'true'
        if ($alive -and [DateTime]::UtcNow -ge $deadline) { throw "Workload $Label exceeded its stop deadline." }
    } while ($alive)
    Get-Metrics "$prefix.after.prom"

    for ($i = 0; $i -lt $Rooms; $i++) {
        docker logs $workloads[$i] 2>&1 | Set-Content -Encoding utf8 -LiteralPath "$prefix.load-$i.log"
        if ((docker inspect --format '{{.State.ExitCode}}' $workloads[$i]) -ne '0') {
            throw "Workload $Label failed. See $prefix.load-$i.log."
        }
    }
    $cleanupTimer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $activeRooms = Invoke-Room @('list') | Out-String
        $stillActive = @($roomNames | Where-Object { $activeRooms.Contains($_) }).Count
        if ($stillActive) { Start-Sleep -Milliseconds 400 }
    } while ($stillActive -and $cleanupTimer.Elapsed.TotalSeconds -lt 20)

    $result = [ordered]@{
        stage = $Label; rooms = $Rooms; participantsPerRoom = $Publishers + $Subscribers
        videoAndAudioPublishers = $Publishers; subscribers = $Subscribers; seconds = $Seconds
        roomCreateCliMs = $create; roomsRemaining = $stillActive
        cleanupObservedMs = [math]::Round($cleanupTimer.Elapsed.TotalMilliseconds, 2)
    }
    $result | ConvertTo-Json -Compress | Tee-Object -FilePath "$prefix.summary.json"
    if ($stillActive) { throw "Rooms were retained past the expected cleanup observation window for $Label." }
}

$madeNetwork = $false
try {
    docker network create --internal $network | Out-Null
    $madeNetwork = $true
    docker run -d --name $name --network $network --network-alias sfu --cpus 0.75 --memory 512m `
        --mount "type=bind,source=$runtime,target=/fixture.yaml,readonly" $image --config /fixture.yaml | Out-Null
    $containers.Add($name)
    $ready = $false
    for ($i = 0; $i -lt 25; $i++) {
        try {
            Get-Metrics (Join-Path $results 'initial.prom')
            $ready = $true
            break
        } catch { Start-Sleep -Milliseconds 250 }
    }
    if (!$ready) {
        docker logs $name
        throw 'Disposable LiveKit did not become ready.'
    }
    "Evidence: $results"
    if ($Stage -in '3', 'all') { Invoke-Stage '3' 2 1 1 }
    if ($Stage -in '6', 'all') { Invoke-Stage '6' 3 3 1 }
    if ($Stage -in '10', 'all') { Invoke-Stage '10' 5 5 1 }
    if ($Stage -in 'multi', 'all') { Invoke-Stage 'multi' 2 1 2 }
} finally {
    $PSNativeCommandUseErrorActionPreference = $false
    foreach ($container in $containers) { docker rm -f $container | Out-Null }
    if ($madeNetwork) { docker network rm $network | Out-Null }
    if (Test-Path -LiteralPath $runtime) { Remove-Item -LiteralPath $runtime }
}
