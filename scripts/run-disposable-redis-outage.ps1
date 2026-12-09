# Dedicated outage drill. Never targets or changes the ordinary integration environment.
$ErrorActionPreference = 'Stop'
$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$prefix = "yana-redis-outage-$tag"
$network = "$prefix-net"
$pgName = "$prefix-pg"
$redisName = "$prefix-redis"
$runnerName = "$prefix-runner"
$root = Split-Path -Parent $PSScriptRoot
$temp = Join-Path ([IO.Path]::GetTempPath()) $prefix
$snapshot = Join-Path $temp 'source'
$markers = Join-Path $temp 'markers'
New-Item -ItemType Directory -Path $snapshot, $markers | Out-Null
$created = @()
$networkId = $null
function RunDocker([string[]]$dockerArgs) {
  $value = & docker @dockerArgs
  if ($LASTEXITCODE -ne 0) { throw "Docker command failed: $($dockerArgs[0]) (exit $LASTEXITCODE)" }
  return $value
}
function ConvertTo-IPv4Number([string]$address) {
  $bytes = [Net.IPAddress]::Parse($address).GetAddressBytes()
  if ($bytes.Length -ne 4) { throw "Expected IPv4 address: $address" }
  return ([uint64]$bytes[0] -shl 24) -bor ([uint64]$bytes[1] -shl 16) -bor
    ([uint64]$bytes[2] -shl 8) -bor [uint64]$bytes[3]
}
function Test-CidrOverlap([string]$left, [string]$right) {
  $leftParts = $left.Split('/'); $rightParts = $right.Split('/')
  if ($leftParts.Count -ne 2 -or $rightParts.Count -ne 2) { return $false }
  $leftPrefix = [int]$leftParts[1]; $rightPrefix = [int]$rightParts[1]
  $leftMask = if ($leftPrefix -eq 0) { [uint64]0 } else { ([uint64]4294967295 -shl (32 - $leftPrefix)) -band [uint64]4294967295 }
  $rightMask = if ($rightPrefix -eq 0) { [uint64]0 } else { ([uint64]4294967295 -shl (32 - $rightPrefix)) -band [uint64]4294967295 }
  $leftAddress = ConvertTo-IPv4Number $leftParts[0]
  $rightAddress = ConvertTo-IPv4Number $rightParts[0]
  $leftNetwork = $leftAddress -band $leftMask
  $rightNetwork = $rightAddress -band $rightMask
  $leftLast = $leftNetwork -bor ([uint64]4294967295 - $leftMask)
  $rightLast = $rightNetwork -bor ([uint64]4294967295 - $rightMask)
  return ($leftNetwork -le $rightLast -and $rightNetwork -le $leftLast)
}
function WaitForMarker([string]$name, [int]$seconds = 60) {
  $deadline = [DateTime]::UtcNow.AddSeconds($seconds)
  while (-not (Test-Path -LiteralPath (Join-Path $markers $name))) {
    if (Test-Path -LiteralPath (Join-Path $markers 'exit')) { throw 'Drill exited before expected marker' }
    if ([DateTime]::UtcNow -gt $deadline) { throw "Timed out waiting for $name" }
    Start-Sleep -Milliseconds 200
  }
}
try {
  & robocopy $root $snapshot /E /XD .git node_modules .archify output /XF .env .env.* /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Source snapshot failed: $LASTEXITCODE" }
  New-Item -ItemType Directory -Path (Join-Path $snapshot 'node_modules') | Out-Null
  $networkIds = @(& docker network ls -q)
  if ($LASTEXITCODE -ne 0) { throw 'Could not inspect Docker networks; refusing outage network creation.' }
  $existingNetworks = @()
  if ($networkIds.Count -gt 0) { $existingNetworks = @(RunDocker (@('network','inspect') + $networkIds) | ConvertFrom-Json) }
  $usedCidrs = @(
    foreach ($entry in $existingNetworks) { foreach ($config in $entry.IPAM.Config) { if ($config.Subnet) { $config.Subnet } } }
    foreach ($route in Get-NetRoute -AddressFamily IPv4 -ErrorAction Stop) {
      $routeCidr = [string]$route.DestinationPrefix
      if ($routeCidr -and $routeCidr -ne '0.0.0.0/0' -and $routeCidr -notmatch '^(127|224|239|255)\.') { $routeCidr }
    }
  ) | Select-Object -Unique
  $candidateSubnet = $null
  foreach ($thirdOctet in 220..254) {
    $proposed = "10.$thirdOctet.0.0/16"
    if (-not ($usedCidrs | Where-Object { Test-CidrOverlap $proposed $_ })) { $candidateSubnet = $proposed; break }
  }
  if (-not $candidateSubnet) { throw 'No non-overlapping internal IPv4 subnet is available; refusing outage network creation.' }
  $networkId = (RunDocker @('network','create','--internal','--subnet',$candidateSubnet,'--label',"yana.outage=$tag",$network)).Trim()
  $pgId = (RunDocker @('run','-d','--name',$pgName,'--label',"yana.outage=$tag",'--network',$network,'--network-alias','yana-candidate-phase03-postgres','--tmpfs','/var/lib/postgresql/data:rw', '-e','POSTGRES_USER=yana_candidate','-e','POSTGRES_PASSWORD=disposable-only','-e','POSTGRES_DB=yana_candidate_test','postgres:16-alpine')).Trim(); $created += $pgId
  $redisId = (RunDocker @('run','-d','--name',$redisName,'--label',"yana.outage=$tag",'--network',$network,'--network-alias','yana-candidate-phase03-redis','--tmpfs','/data:rw','redis:7-alpine','redis-server','--save','','--appendonly','no')).Trim(); $created += $redisId
  $runnerId = (RunDocker @('run','-d','--name',$runnerName,'--label',"yana.outage=$tag",'--network',$network,
    '-v',"${snapshot}:/workspace:rw",'-v','yana-phase03b3b-node-modules:/workspace/node_modules:ro','-v',"${markers}:/outage-markers:rw",'-w','/workspace',
    '-e','YANA_INTEGRATION_ISOLATED=true','-e','YANA_REDIS_OUTAGE_DRILL=true','-e','POSTGRES_HOST=yana-candidate-phase03-postgres','-e','POSTGRES_PORT=5432','-e','POSTGRES_USER=yana_candidate','-e','POSTGRES_PASSWORD=disposable-only','-e','POSTGRES_DB=yana_candidate_test','-e','POSTGRES_INTEGRATION_DB=yana_candidate_test','-e','REDIS_HOST=yana-candidate-phase03-redis','-e','REDIS_PORT=6379','-e','REDIS_DB=1','-e','REDIS_INTEGRATION_DB=1','-e','TRANSCRIPTION_MODEL=stub','node:24-alpine','tail','-f','/dev/null')).Trim(); $created += $runnerId
  $netInfo = (RunDocker @('network','inspect',$networkId) | ConvertFrom-Json)[0]
  if (-not $netInfo.Internal -or $netInfo.Labels.'yana.outage' -ne $tag) { throw 'Network isolation verification failed' }
  $members = @($netInfo.Containers.PSObject.Properties.Name | Sort-Object)
  if (Compare-Object ($created | Sort-Object) $members) { throw 'Unexpected network membership' }
  foreach ($id in $created) {
    $info = (RunDocker @('inspect',$id) | ConvertFrom-Json)[0]
    if ($info.Id -ne $id -or $info.Config.Labels.'yana.outage' -ne $tag -or -not $info.State.Running -or @($info.NetworkSettings.Networks.PSObject.Properties).Count -ne 1) { throw 'Container identity verification failed' }
    if ($id -eq $pgId -and ($info.Mounts.Count -ne 0 -or -not $info.HostConfig.Tmpfs.'/var/lib/postgresql/data')) { throw 'PostgreSQL storage is not disposable' }
    if ($id -eq $redisId -and ($info.Mounts.Count -ne 0 -or -not $info.HostConfig.Tmpfs.'/data')) { throw 'Redis storage is not disposable' }
  }
  $dnsProbe = 'const d=process.getBuiltinModule(String.fromCharCode(110,111,100,101,58,100,110,115));Promise.all([d.promises.lookup(String.fromCharCode(121,97,110,97,45,99,97,110,100,105,100,97,116,101,45,112,104,97,115,101,48,51,45,112,111,115,116,103,114,101,115)),d.promises.lookup(String.fromCharCode(121,97,110,97,45,99,97,110,100,105,100,97,116,101,45,112,104,97,115,101,48,51,45,114,101,100,105,115))]).then(x=>console.log(x.map(y=>y.address).join(String.fromCharCode(44))))'
  $addresses = (RunDocker @('exec',$runnerId,'node','-e',$dnsProbe)).Trim()
  $expected = @((($netInfo.Containers.$pgId).IPv4Address -split '/')[0], (($netInfo.Containers.$redisId).IPv4Address -split '/')[0]) -join ','
  if ($addresses -ne $expected) { throw 'DNS targets do not match test containers' }
  RunDocker @('exec',$runnerId,'node','-e','if(process.env.UPSTASH_REDIS_REST_URL||process.env.UPSTASH_REDIS_REST_TOKEN)process.exit(1)') | Out-Null
  Write-Host "Verified internal network $networkId; PostgreSQL $pgId; Redis $redisId; runner $runnerId"
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  do { & docker exec $pgId pg_isready -U yana_candidate -d yana_candidate_test *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Milliseconds 300 } while ([DateTime]::UtcNow -lt $deadline)
  if ($LASTEXITCODE -ne 0) { throw 'Disposable PostgreSQL did not start' }
  RunDocker @('exec',$runnerId,'npm','run','db:migrate') | Out-Host
  RunDocker @('exec','-d',$runnerId,'sh','-c','./node_modules/.bin/vitest run --no-cache --config vitest.integration.config.ts src/storage/redisOutageDrill.integration.test.ts > /outage-markers/test.log 2>&1; echo $? > /outage-markers/exit') | Out-Null
  WaitForMarker 'ready'
  $redisInfo = (RunDocker @('inspect',$redisId) | ConvertFrom-Json)[0]
  if ($redisInfo.Id -ne $redisId -or $redisInfo.Config.Labels.'yana.outage' -ne $tag -or -not $redisInfo.State.Running -or -not $redisInfo.NetworkSettings.Networks.$network) { throw 'Redis identity changed before outage' }
  RunDocker @('stop','--time','2',$redisId) | Out-Null
  if (((RunDocker @('inspect',$redisId) | ConvertFrom-Json)[0]).State.Running) { throw 'Redis did not stop' }
  RunDocker @('exec',$pgId,'pg_isready','-U','yana_candidate','-d','yana_candidate_test') | Out-Null
  [IO.File]::WriteAllText((Join-Path $markers 'down'),'Redis container stopped; PostgreSQL ready')
  WaitForMarker 'committed'
  Write-Host "Committed while Redis stopped: $(Get-Content -Raw (Join-Path $markers 'committed'))"
  RunDocker @('start',$redisId) | Out-Null
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  do { & docker exec $redisId redis-cli ping *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Milliseconds 200 } while ([DateTime]::UtcNow -lt $deadline)
  if ($LASTEXITCODE -ne 0) { throw 'Disposable Redis did not recover' }
  $recovered = (RunDocker @('inspect',$redisId) | ConvertFrom-Json)[0]
  if ($recovered.Id -ne $redisId -or $recovered.Config.Labels.'yana.outage' -ne $tag -or -not $recovered.State.Running -or -not $recovered.NetworkSettings.Networks.$network) { throw 'Redis recovery identity verification failed' }
  Write-Host "Recovered the same Redis container $redisId"
  [IO.File]::WriteAllText((Join-Path $markers 'up'),'same Redis container restarted')
  WaitForMarker 'exit' 60
  Get-Content -LiteralPath (Join-Path $markers 'test.log') | Out-Host
  $code = [int](Get-Content -Raw (Join-Path $markers 'exit')).Trim()
  if ($code -ne 0) { throw "Outage test failed: $code" }
} finally {
  if (Test-Path -LiteralPath (Join-Path $markers 'test.log')) { Copy-Item -LiteralPath (Join-Path $markers 'test.log') -Destination (Join-Path ([IO.Path]::GetTempPath()) "$prefix.log") }
  # A failed docker run can leave a labelled but unstarted container without
  # returning its id. Include only containers bearing this run's unique label.
  $labelled = @(& docker ps -aq --no-trunc --filter "label=yana.outage=$tag")
  $created = @($created + $labelled | Select-Object -Unique)
  foreach ($id in $created) {
    $info = (& docker inspect $id 2>$null | ConvertFrom-Json)[0]
    if ($info -and $info.Id -eq $id -and $info.Config.Labels.'yana.outage' -eq $tag) { & docker rm -f $id *> $null }
  }
  if ($networkId) { $info = (& docker network inspect $networkId 2>$null | ConvertFrom-Json)[0]; if ($info -and $info.Id -eq $networkId -and $info.Labels.'yana.outage' -eq $tag) { & docker network rm $networkId *> $null } }
  Write-Host "Drill artifacts retained in $temp"
}
