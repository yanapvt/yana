# Runs integration tests from a source-verified candidate only. This does not
# start, stop, or remove candidate resources; it only launches a test process
# inside the already isolated candidate application container.
param(
  [Parameter(Mandatory=$true)][string]$EvidencePath,
  [string[]]$TestFiles = @('src/storage/websiteResultActionToken.integration.test.ts',
    'src/storage/websiteResultActionRoute.integration.test.ts',
    'src/storage/metaUiActionRoute.integration.test.ts')
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $EvidencePath -PathType Leaf)) { throw 'Candidate evidence file is missing.' }
$evidence = Get-Content -LiteralPath $EvidencePath -Raw | ConvertFrom-Json
$base = Split-Path -Parent ([IO.Path]::GetFullPath($EvidencePath))
$manifestPath = Join-Path $base 'source-manifest.txt'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw 'Source manifest is missing.' }
$manifestHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $manifestPath).Hash.ToLowerInvariant()
if ($manifestHash -ne $evidence.sourceManifestSha256) { throw 'Candidate source manifest hash does not match evidence.' }
$source = [IO.Path]::GetFullPath([string]$evidence.source)
if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw 'Candidate source snapshot is missing.' }

# Re-hash the mounted candidate source before executing anything.
foreach ($line in Get-Content -LiteralPath $manifestPath) {
  if ($line -notmatch '^(.+) ([a-f0-9]{64})$') { throw 'Malformed source manifest entry.' }
  $relative = $Matches[1].Replace('/', [IO.Path]::DirectorySeparatorChar)
  $expectedHash = $Matches[2]
  $file = [IO.Path]::GetFullPath((Join-Path $source $relative))
  if (-not $file.StartsWith($source.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or
      -not (Test-Path -LiteralPath $file -PathType Leaf) -or
      (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant() -ne $expectedHash) {
    throw "Candidate source file failed manifest verification: $relative"
  }
}

$ids = @([string]$evidence.postgres, [string]$evidence.redis, [string]$evidence.llmStub, [string]$evidence.application)
if ($ids.Where({ -not $_ }).Count -or $ids.Count -ne 4) { throw 'Candidate container identities are incomplete.' }
$infos = @{}
foreach ($id in $ids) {
  $raw = & docker inspect $id
  if ($LASTEXITCODE -ne 0) { throw "Could not inspect candidate container $id." }
  $info = ($raw | ConvertFrom-Json)[0]
  if ($info.Id -ne $id -or -not $info.State.Running -or @($info.NetworkSettings.Networks.PSObject.Properties).Count -ne 1 -or
      @($info.NetworkSettings.Ports.PSObject.Properties.Value | Where-Object { $_ }).Count -ne 0) {
    throw "Candidate container identity or isolation check failed: $id"
  }
  $infos[$id] = $info
}
$networkId = [string]$evidence.network
$rawNetwork = & docker network inspect $networkId
if ($LASTEXITCODE -ne 0) { throw 'Could not inspect candidate network.' }
$network = ($rawNetwork | ConvertFrom-Json)[0]
$tag = [string]$infos[$evidence.application].Config.Labels.'yana.candidate'
if (-not $tag -or @($ids | Where-Object { $infos[$_].Config.Labels.'yana.candidate' -ne $tag }).Count -gt 0 -or
    $network.Id -ne $networkId -or -not $network.Internal -or $network.Labels.'yana.candidate' -ne $tag -or
    (Compare-Object ($ids | Sort-Object) (@($network.Containers.PSObject.Properties.Name | Sort-Object)))) {
  throw 'Candidate network is not the expected isolated topology.'
}
foreach ($pair in @(@($evidence.postgres,'/var/lib/postgresql/data'),@($evidence.redis,'/data'))) {
  $info = $infos[$pair[0]]
  if (@($info.Mounts).Count -ne 0 -or -not $info.HostConfig.Tmpfs.($pair[1])) {
    throw "Candidate data storage is not disposable: $($pair[0])"
  }
}
$sourceMount = @($infos[$evidence.application].Mounts | Where-Object { $_.Destination -eq '/app' })
$mountedSourcePath = $null
if ($sourceMount.Count -eq 1) {
  $dockerSourcePath = [string]$sourceMount[0].Source
  # Docker Desktop reports Windows bind mounts using its Linux-side host path.
  # Translate only that documented shape, then require an exact host-path match.
  if ($dockerSourcePath -match '^/run/desktop/mnt/host/([A-Za-z])/(.+)$') {
    $mountedSourcePath = [IO.Path]::GetFullPath("$($Matches[1]):\$($Matches[2].Replace('/','\'))")
  } elseif ($dockerSourcePath -match '^[A-Za-z]:\\') {
    $mountedSourcePath = [IO.Path]::GetFullPath($dockerSourcePath)
  }
}
if ($sourceMount.Count -ne 1 -or -not $mountedSourcePath -or
    -not [string]::Equals($mountedSourcePath.TrimEnd('\'), $source.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Running application is not mounted from the source snapshot in the evidence.'
}
$app = [string]$evidence.application
$pgId = [string]$evidence.postgres
$redisId = [string]$evidence.redis
$llmId = [string]$evidence.llmStub
$probe = 'const d=process.getBuiltinModule(String.fromCharCode(110,111,100,101,58,100,110,115));Promise.all(process.argv.slice(1).map(h=>d.promises.lookup(h))).then(x=>console.log(x.map(y=>y.address).join(String.fromCharCode(44))))'
$dns = (& docker exec $app node -e $probe 'yana-candidate-phase03-postgres' 'yana-candidate-phase03-redis' 'candidate-llm').Trim()
if ($LASTEXITCODE -ne 0) { throw 'Candidate service DNS verification failed.' }
$expectedDns = @(
  (($network.Containers.$pgId).IPv4Address -split '/')[0],
  (($network.Containers.$redisId).IPv4Address -split '/')[0],
  (($network.Containers.$llmId).IPv4Address -split '/')[0]
) -join ','
if ($dns -ne $expectedDns) { throw 'Candidate DNS does not resolve to the attested disposable services.' }
$database = (& docker exec $pgId psql -U yana_candidate -d yana_candidate_test -Atqc 'select current_database()')
if ($LASTEXITCODE -ne 0 -or $database.Trim() -ne 'yana_candidate_test') { throw 'PostgreSQL target identity check failed.' }
$redisPing = (& docker exec $redisId redis-cli -n 1 ping)
if ($LASTEXITCODE -ne 0 -or $redisPing.Trim() -ne 'PONG') { throw 'Redis target identity check failed.' }
$appEnv = @($infos[$evidence.application].Config.Env)
if ($appEnv -match '^UPSTASH_REDIS_REST_(URL|TOKEN)=') { throw 'Candidate includes a forbidden Upstash target.' }
Write-Host "Verified current-source candidate manifest $manifestHash; network $networkId; PostgreSQL $pgId; Redis $redisId; app $app"

$runnerSource = @'
const fs=require('node:fs/promises');
const {spawnSync}=require('node:child_process');
const path=require('node:path');
(async()=>{
  const work=await fs.mkdtemp('/tmp/yana-current-candidate-integration-');
  for(const entry of await fs.readdir('/app',{withFileTypes:true})){
    const name=entry.name;
    if(name==='.git'||name==='.archify'||name==='output'||name.startsWith('.env')) continue;
    const target=path.join('/app',name), destination=path.join(work,name);
    if(name==='package.json'||name==='vitest.integration.config.ts') await fs.copyFile(target,destination);
    else await fs.symlink(target,destination,entry.isDirectory()?'dir':'file');
  }
  const result=spawnSync('npm',['run','test:integration','--','--no-cache',...process.argv.slice(2)],{cwd:work,stdio:'inherit',env:process.env});
  process.exitCode=result.status??1;
})().catch(error=>{console.error(error);process.exitCode=1});
'@
$runnerBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($runnerSource))
$runnerEval = 'eval(Buffer.from(process.argv[1],String.fromCharCode(98,97,115,101,54,52)).toString())'
$arguments = @('exec','-e','NODE_ENV=test','-e','YANA_INTEGRATION_ISOLATED=true',
  '-e','POSTGRES_HOST=yana-candidate-phase03-postgres','-e','POSTGRES_PORT=5432',
  '-e','POSTGRES_USER=yana_candidate','-e','POSTGRES_PASSWORD=synthetic-only',
  '-e','POSTGRES_DB=yana_candidate_test','-e','POSTGRES_INTEGRATION_DB=yana_candidate_test',
  '-e','REDIS_HOST=yana-candidate-phase03-redis','-e','REDIS_PORT=6379','-e','REDIS_DB=1',
  '-e','REDIS_INTEGRATION_DB=1','-e','TRANSCRIPTION_MODEL=stub',$app,
  'node','-e',$runnerEval,$runnerBase64) + $TestFiles
& docker @arguments
if ($LASTEXITCODE -ne 0) { throw "Protected current-candidate integration tests failed with exit $LASTEXITCODE." }
