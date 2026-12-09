# Creates a separate, internal candidate without modifying any existing runtime.
# Successful runs are intentionally left running for subsequent verification.
param(
  [string]$CandidateRoot = [IO.Path]::GetTempPath(),
  [long]$MinimumFreeBytes = 4GB
)
$ErrorActionPreference = 'Stop'
$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$candidateNamePrefix = "yana-current-candidate-$tag"
$prefix = $candidateNamePrefix
$network = "$candidateNamePrefix-net"
$root = Split-Path -Parent $PSScriptRoot
$candidateRootPath = [IO.Path]::GetFullPath($CandidateRoot)
$workspaceDrive = [IO.Path]::GetPathRoot($root).TrimEnd('\').TrimEnd(':')
$candidateDriveRoot = [IO.Path]::GetPathRoot($candidateRootPath)
if ($candidateDriveRoot -notmatch '^[A-Za-z]:\\$') { throw 'CandidateRoot must be on a local drive.' }
$candidateDrive = $candidateDriveRoot.Substring(0, 1)
foreach ($drive in @($workspaceDrive, $candidateDrive | Select-Object -Unique)) {
  $freeBytes = (Get-PSDrive -Name $drive -PSProvider FileSystem).Free
  if ($freeBytes -lt $MinimumFreeBytes) {
    throw "Candidate preparation requires at least $MinimumFreeBytes free bytes on $drive`:; found $freeBytes. No snapshot or container was created."
  }
}
$base = Join-Path $candidateRootPath $candidateNamePrefix
$source = Join-Path $base 'source'
$control = Join-Path $base 'control'
New-Item -ItemType Directory -Path $source,$control | Out-Null
$created = @()
$networkId = $null
$completed = $false
function Invoke-CandidateDocker([string[]]$dockerArgs) {
  $result = & docker @dockerArgs
  if ($LASTEXITCODE -ne 0) { throw "Docker $($dockerArgs[0]) failed with exit $LASTEXITCODE" }
  return $result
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
try {
  & robocopy $root $source /E /R:1 /W:1 /MT:8 /XD .git node_modules .archify output dist .npm-cache .agents .kiro .secrets logs tmp /XF .env .env.* .npmrc *.pem *.key *.pfx *.log /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Source copy failed: $LASTEXITCODE" }
  New-Item -ItemType Directory -Path (Join-Path $source 'node_modules') | Out-Null
  $files = @(Get-ChildItem -LiteralPath $source -File -Recurse | Sort-Object FullName)
  $sourceUri = [Uri]::new(($source.TrimEnd('\') + '\'))
  $manifest = foreach ($file in $files) {
    $relativeUri = $sourceUri.MakeRelativeUri([Uri]::new($file.FullName))
    $relative = [Uri]::UnescapeDataString($relativeUri.ToString()).Replace('/', '\')
    $original = Join-Path $root $relative
    if (-not (Test-Path -LiteralPath $original -PathType Leaf)) { throw "Snapshot has unexpected file: $relative" }
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash.ToLowerInvariant()
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $original).Hash.ToLowerInvariant() -ne $hash) { throw "Source changed during snapshot: $relative" }
    "$($relative.Replace('\','/')) $hash"
  }
  $manifestPath = Join-Path $base 'source-manifest.txt'
  [IO.File]::WriteAllLines($manifestPath, [string[]]$manifest, [Text.UTF8Encoding]::new($false))
  $fingerprint = (Get-FileHash -Algorithm SHA256 -LiteralPath $manifestPath).Hash.ToLowerInvariant()
  Write-Host "Source manifest SHA256 $fingerprint; files $($files.Count); HEAD $((git -C $root rev-parse HEAD).Trim())"
  Invoke-CandidateDocker @('run','--rm','--network','none','-v',"${source}:/workspace:rw",'-v','yana-phase03b3b-node-modules:/workspace/node_modules:ro','-w','/workspace','node:24-alpine','npm','run','build') | Out-Host
  $artifacts = @('dist/index.js','dist/orchestration/ConversationControlPlane.js','dist/services/ConversationMessageService.js','dist/orchestration/ActiveConversationStateLoader.js')
  $artifactHashes = @{}
  foreach ($path in $artifacts) { $artifactHashes[$path] = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $source $path)).Hash.ToLowerInvariant() }
  $existingNetworkIds = @(& docker network ls -q)
  if ($LASTEXITCODE -ne 0) { throw 'Could not inspect existing Docker networks; refusing candidate network creation.' }
  $existingNetworks = @()
  if ($existingNetworkIds.Count -gt 0) { $existingNetworks = @(Invoke-CandidateDocker (@('network','inspect') + $existingNetworkIds) | ConvertFrom-Json) }
  $usedCidrs = @(
    foreach ($entry in $existingNetworks) { foreach ($config in $entry.IPAM.Config) { if ($config.Subnet) { $config.Subnet } } }
    foreach ($route in Get-NetRoute -AddressFamily IPv4 -ErrorAction Stop) {
      $routeCidr = [string]$route.DestinationPrefix
      if ($routeCidr -and $routeCidr -ne '0.0.0.0/0' -and $routeCidr -notmatch '^(127|224|239|255)\.') { $routeCidr }
    }
  ) | Select-Object -Unique
  $candidateSubnet = $null
  # Retained candidates can exhaust the adjacent 10/8 range. Fall back to
  # other RFC1918 /16 networks, checking every Docker subnet and host route
  # before creating an internal candidate network.
  $candidateSubnets = @(
    foreach ($thirdOctet in 220..254) { "10.$thirdOctet.0.0/16" }
    foreach ($secondOctet in 16..31) { "172.$secondOctet.0.0/16" }
  )
  foreach ($proposed in $candidateSubnets) {
    if (-not ($usedCidrs | Where-Object { Test-CidrOverlap $proposed $_ })) {
      $candidateSubnet = $proposed
      break
    }
  }
  if (-not $candidateSubnet) { throw 'No non-overlapping internal IPv4 subnet is available; refusing candidate network creation.' }
  $networkId = (Invoke-CandidateDocker @('network','create','--internal','--subnet',$candidateSubnet,'--label',"yana.candidate=$tag",$network)).Trim()
  $pgId = (Invoke-CandidateDocker @('run','-d','--name',"$prefix-pg",'--label',"yana.candidate=$tag",'--network',$network,'--network-alias','candidate-postgres','--network-alias','yana-candidate-phase03-postgres','--tmpfs','/var/lib/postgresql/data:rw','-e','POSTGRES_USER=yana_candidate','-e','POSTGRES_PASSWORD=synthetic-only','-e','POSTGRES_DB=yana_candidate_test','postgres:16-alpine')).Trim(); $created += $pgId
  $redisId = (Invoke-CandidateDocker @('run','-d','--name',"$prefix-redis",'--label',"yana.candidate=$tag",'--network',$network,'--network-alias','candidate-redis','--network-alias','yana-candidate-phase03-redis','--tmpfs','/data:rw','redis:7-alpine','redis-server','--save','','--appendonly','no')).Trim(); $created += $redisId
  $stubConfig = Join-Path $control 'semantic-responses.json'
  [IO.File]::WriteAllText($stubConfig, '{"generation":"empty","responses":[]}', [Text.UTF8Encoding]::new($false))
  $stubId = (Invoke-CandidateDocker @('run','-d','--name',"$prefix-llm",'--label',"yana.candidate=$tag",'--network',$network,'--network-alias','candidate-llm','-v',"${source}:/app:ro",'-v',"${control}:/control:ro",'node:24-alpine','node','/app/scripts/controlled-candidate-llm.cjs')).Trim(); $created += $stubId
  $deadline = [DateTime]::UtcNow.AddSeconds(40)
  do { & docker exec $pgId pg_isready -U yana_candidate -d yana_candidate_test *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Milliseconds 300 } while ([DateTime]::UtcNow -lt $deadline)
  if ($LASTEXITCODE -ne 0) { throw 'Disposable PostgreSQL was not ready' }
  $common = @('-e','NODE_ENV=development','-e','POSTGRES_HOST=candidate-postgres','-e','POSTGRES_PORT=5432','-e','POSTGRES_USER=yana_candidate','-e','POSTGRES_PASSWORD=synthetic-only','-e','POSTGRES_DB=yana_candidate_test','-e','REDIS_HOST=candidate-redis','-e','REDIS_PORT=6379','-e','REDIS_DB=1','-e','LLM_PROVIDER=openai','-e','LLM_API_KEY=synthetic-only','-e','LLM_MODEL=controlled-stub','-e','LLM_BASE_URL=http://candidate-llm:18081/v1','-e','META_WHATSAPP_APP_SECRET=candidate-only-meta-webhook-secret','-e','TRANSCRIPTION_MODEL=disabled','-e','PROACTIVE_MESSAGING_ENABLED=false')
  Invoke-CandidateDocker (@('run','--rm','--network',$network,'-v',"${source}:/app:ro",'-v','yana-phase03b3b-node-modules:/app/node_modules:ro','-w','/app') + $common + @('node:24-alpine','npm','run','db:migrate')) | Out-Host
  $appId = (Invoke-CandidateDocker (@('run','-d','--name',"$prefix-app",'--label',"yana.candidate=$tag",'--network',$network,'-v',"${source}:/app:ro",'-v','yana-phase03b3b-node-modules:/app/node_modules:ro','-w','/app') + $common + @('node:24-alpine','node','dist/index.js'))).Trim(); $created += $appId
  $net = (Invoke-CandidateDocker @('network','inspect',$networkId) | ConvertFrom-Json)[0]
  if (-not $net.Internal -or $net.Labels.'yana.candidate' -ne $tag -or (Compare-Object ($created | Sort-Object) (@($net.Containers.PSObject.Properties.Name) | Sort-Object))) { throw 'Candidate network identity or membership mismatch' }
  foreach ($id in $created) {
    $info = (Invoke-CandidateDocker @('inspect',$id) | ConvertFrom-Json)[0]
    if ($info.Id -ne $id -or $info.Config.Labels.'yana.candidate' -ne $tag -or -not $info.State.Running -or @($info.NetworkSettings.Networks.PSObject.Properties).Count -ne 1 -or @($info.NetworkSettings.Ports.PSObject.Properties.Value | Where-Object { $_ }).Count -ne 0) { throw 'Candidate container isolation check failed' }
    if ($id -eq $pgId -and ($info.Mounts.Count -ne 0 -or -not $info.HostConfig.Tmpfs.'/var/lib/postgresql/data')) { throw 'PostgreSQL is not disposable' }
    if ($id -eq $redisId -and ($info.Mounts.Count -ne 0 -or -not $info.HostConfig.Tmpfs.'/data')) { throw 'Redis is not disposable' }
  }
  $dnsProbe = 'Promise.all(process.argv.slice(1).map(x=>require(String.fromCharCode(100,110,115)).promises.lookup(x))).then(x=>console.log(x.map(y=>y.address).join(String.fromCharCode(44))))'
  $dns = (Invoke-CandidateDocker @('exec',$appId,'node','-e',$dnsProbe,'candidate-postgres','candidate-redis','candidate-llm')).Trim()
  $expected = @(
    foreach ($id in @($pgId,$redisId,$stubId)) {
      (($net.Containers.$id).IPv4Address -split '/')[0]
    }
  ) -join ','
  if ($dns -ne $expected) { throw 'Candidate service DNS does not match isolated containers' }
  foreach ($path in $artifacts) {
    $inside = ((Invoke-CandidateDocker @('exec',$appId,'sha256sum',"/app/$path") | Select-Object -First 1) -split '\s+')[0]
    if ($inside -ne $artifactHashes[$path]) { throw "Running artifact mismatch: $path" }
  }
  $process = Invoke-CandidateDocker @('top',$appId) | Out-String
  $containerInfo = (Invoke-CandidateDocker @('inspect',$appId) | ConvertFrom-Json)[0]
  $command = (@($containerInfo.Config.Entrypoint) + @($containerInfo.Config.Cmd)) -join ' '
  if ($process -notmatch 'node\s+dist/index.js' -or $command -notmatch 'node dist/index.js' -or $containerInfo.Config.WorkingDir -ne '/app') { throw 'Unexpected candidate process' }
  $healthProbe = 'fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'
  do { & docker exec $appId node -e $healthProbe 'http://127.0.0.1:3000/health' *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Milliseconds 400 } while ([DateTime]::UtcNow -lt $deadline)
  if ($LASTEXITCODE -ne 0) { throw 'Candidate health check failed' }
  $probe = @{ generation='readiness-probe'; responses=@(@{ intent='general_inquiry'; responseText='CONTROL_A' },@{ intent='general_inquiry'; responseText='CONTROL_B' }) } | ConvertTo-Json -Depth 6 -Compress
  [IO.File]::WriteAllText($stubConfig, $probe, [Text.UTF8Encoding]::new($false))
  $semanticProbe = '(async()=>{for(let i=0;i<2;i++){let r=await fetch(process.argv[1],{method:String.fromCharCode(80,79,83,84),body:JSON.stringify({})});let x=await r.json();console.log(JSON.parse(x.choices[0].message.tool_calls[0].function.arguments).responseText)}})().catch(()=>process.exit(1))'
  $probeOutput = (Invoke-CandidateDocker @('exec',$appId,'node','-e',$semanticProbe,'http://candidate-llm:18081/v1/chat/completions')) -join ','
  if ($probeOutput -ne 'CONTROL_A,CONTROL_B') { throw 'Semantic response control probe failed' }
  [IO.File]::WriteAllText($stubConfig, '{"generation":"ready","responses":[]}', [Text.UTF8Encoding]::new($false))
  $evidence = @{ head=(git -C $root rev-parse HEAD).Trim(); sourceManifestSha256=$fingerprint; artifactHashes=$artifactHashes;
    network=$networkId; networkSubnet=$candidateSubnet; postgres=$pgId; redis=$redisId; llmStub=$stubId; application=$appId; source=$source; control=$stubConfig;
    process=$command; semanticProbe=$probeOutput; nodeEnv='development'; generatedAt=(Get-Date).ToUniversalTime().ToString('o') }
  $evidence | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $base 'candidate-evidence.json') -Encoding utf8
  Invoke-CandidateDocker @('logs',$appId) 2>&1 | Set-Content -LiteralPath (Join-Path $base 'startup.log') -Encoding utf8
  Write-Host "Candidate verified; evidence $base\candidate-evidence.json; control $stubConfig"
  $completed = $true
} finally {
  if (-not $completed) {
    $labelled = @(& docker ps -aq --no-trunc --filter "label=yana.candidate=$tag")
    foreach ($id in @($created + $labelled | Select-Object -Unique)) {
      $info = (& docker inspect $id 2>$null | ConvertFrom-Json)[0]
      if ($info -and $info.Id -eq $id -and $info.Config.Labels.'yana.candidate' -eq $tag) { & docker rm -f $id *> $null }
    }
    if ($networkId) { $net = (& docker network inspect $networkId 2>$null | ConvertFrom-Json)[0]; if ($net -and $net.Id -eq $networkId -and $net.Labels.'yana.candidate' -eq $tag) { & docker network rm $networkId *> $null } }
    Write-Host "Candidate preparation failed; artifacts retained in $base"
  }
}
