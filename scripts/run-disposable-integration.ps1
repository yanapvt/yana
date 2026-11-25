# Verifies the dedicated disposable Docker topology before running integration tests.
$ErrorActionPreference = 'Stop'
$networkName = 'yana-final-isolated-20261125'
$names = @('yana-final-test-runner', 'yana-final-test-postgres', 'yana-final-test-redis', 'yana-final-test-llm')
$network = (docker network inspect $networkName | ConvertFrom-Json)[0]
if ($LASTEXITCODE -ne 0 -or -not $network.Internal) { throw 'Integration network is not internal' }
$actual = @($network.Containers.PSObject.Properties.Value | ForEach-Object { $_.Name } | Sort-Object)
if (Compare-Object ($names | Sort-Object) $actual) { throw 'Unexpected integration network membership' }
$containers = @{}
foreach ($name in $names) {
  $containers[$name] = (docker inspect $name | ConvertFrom-Json)[0]
  if ($LASTEXITCODE -ne 0 -or -not $containers[$name].State.Running -or
      @($containers[$name].NetworkSettings.Networks.PSObject.Properties).Count -ne 1 -or
      -not $containers[$name].NetworkSettings.Networks.$networkName) { throw "Invalid network or state: $name" }
}
foreach ($pair in @(@('yana-final-test-postgres','/var/lib/postgresql/data'), @('yana-final-test-redis','/data'))) {
  $container = $containers[$pair[0]]
  if (@($container.Mounts).Count -ne 0 -or -not $container.HostConfig.Tmpfs.($pair[1])) {
    throw "Persistent or missing tmpfs storage: $($pair[0])"
  }
}
$resolved = docker exec yana-final-test-runner node -e 'Promise.all([require("dns").promises.lookup("yana-candidate-phase03-postgres"),require("dns").promises.lookup("yana-candidate-phase03-redis")]).then(x=>console.log(x.map(y=>y.address).join(",")))'
if ($LASTEXITCODE -ne 0) { throw 'DNS lookup failed' }
$expected = @($containers['yana-final-test-postgres'].NetworkSettings.Networks.$networkName.IPAddress,
  $containers['yana-final-test-redis'].NetworkSettings.Networks.$networkName.IPAddress) -join ','
if ($resolved.Trim() -ne $expected) { throw 'Resolved endpoints do not match disposable containers' }
docker exec yana-final-test-runner node -e 'if(process.env.UPSTASH_REDIS_REST_URL||process.env.UPSTASH_REDIS_REST_TOKEN)process.exit(1)'
if ($LASTEXITCODE -ne 0) { throw 'Upstash configuration is forbidden' }
Write-Host "Verified network $($network.Id), PostgreSQL $($containers['yana-final-test-postgres'].Id), Redis $($containers['yana-final-test-redis'].Id), runner $($containers['yana-final-test-runner'].Id)"
docker exec -e TRANSCRIPTION_MODEL=stub yana-final-test-runner npm run test:integration
exit $LASTEXITCODE
