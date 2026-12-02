param(
    [ValidateSet('baseline', 'concurrency')]
    [string]$Profile = 'baseline',
    [string]$Context = 'docker-desktop',
    [string]$Namespace = 'shift-happens',
    [string]$Image = 'grafana/k6:1.0.0',
    [string]$ResultDirectory = (Join-Path ([System.IO.Path]::GetTempPath()) 'shift-happens-k6')
)

$ErrorActionPreference = 'Stop'
if (-not $env:KUBE_TEST_EMAIL -or -not $env:KUBE_TEST_PASSWORD) {
    throw 'Set KUBE_TEST_EMAIL and KUBE_TEST_PASSWORD for the local test administrator.'
}

function Invoke-Kube {
    $result = & kubectl --context $Context -n $Namespace @args
    if ($LASTEXITCODE -ne 0) { throw "kubectl failed with exit code $LASTEXITCODE" }
    $result
}

function New-KubeResource($Resource) {
    $Resource | ConvertTo-Json -Depth 20 -Compress |
        kubectl --context $Context -n $Namespace create -f -
    if ($LASTEXITCODE -ne 0) { throw 'Could not create Kubernetes test resource.' }
}

$name = 'k6-' + $Profile + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$gatewayIp = Invoke-Kube get service api-gateway -o 'jsonpath={.spec.clusterIP}'
$testPath = Join-Path $PSScriptRoot '../performance/api.js'
$resultFile = Join-Path $ResultDirectory "$name.txt"
New-Item -ItemType Directory -Force $ResultDirectory | Out-Null
try {
    Invoke-Kube create configmap $name --from-file="api.js=$testPath"
    New-KubeResource @{
        apiVersion = 'v1'
        kind = 'Secret'
        metadata = @{ name = $name }
        stringData = @{ PERF_ADMIN_EMAIL = $env:KUBE_TEST_EMAIL; PERF_ADMIN_PASSWORD = $env:KUBE_TEST_PASSWORD }
    }
    New-KubeResource @{
        apiVersion = 'batch/v1'
        kind = 'Job'
        metadata = @{ name = $name }
        spec = @{
            backoffLimit = 0
            activeDeadlineSeconds = 240
            template = @{
                spec = @{
                    restartPolicy = 'Never'
                    automountServiceAccountToken = $false
                    containers = @(@{
                        name = 'k6'
                        image = $Image
                        args = @('run', '/test/api.js')
                        envFrom = @(@{ secretRef = @{ name = $name } })
                        env = @(
                            @{ name = 'PERF_BASE_URL'; value = 'https://localhost' }
                            @{ name = 'PERF_GATEWAY_IP'; value = $gatewayIp }
                            @{ name = 'PERF_P05_ONLY'; value = ($Profile -eq 'concurrency').ToString().ToLowerInvariant() }
                        )
                        volumeMounts = @(@{ name = 'test'; mountPath = '/test'; readOnly = $true })
                    })
                    volumes = @(@{ name = 'test'; configMap = @{ name = $name } })
                }
            }
        }
    }

    $deadline = (Get-Date).AddSeconds(255)
    do {
        $job = Invoke-Kube get job $name -o json | ConvertFrom-Json
        $result = $job.status.conditions | Where-Object { $_.status -eq 'True' -and $_.type -in 'Complete', 'Failed' }
        if ($result) { break }
        Start-Sleep -Seconds 2
    } while ((Get-Date) -lt $deadline)

    @(
        "Context: $Context"
        "Namespace: $Namespace"
        "k6 image: $Image"
        "Deployment images:"
        Invoke-Kube get deployments -o 'custom-columns=NAME:.metadata.name,IMAGES:.spec.template.spec.containers[*].image'
        Invoke-Kube logs "job/$name"
    ) | Tee-Object -FilePath $resultFile
    Write-Host "Result saved to $resultFile"
    if ($result.type -ne 'Complete') { throw "k6 $Profile did not pass." }
} finally {
    foreach ($resource in @('job', 'configmap', 'secret')) {
        Invoke-Kube delete "$resource/$name" --ignore-not-found --wait=false
    }
}
