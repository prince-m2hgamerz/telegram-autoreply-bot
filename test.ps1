# ============================================
# GitHub Profile Views Counter - Request Sender
# Sends 5000 GET requests to the target URL
# ============================================

$url = "https://camo.githubusercontent.com/822f02d1feb2997049706e1fa800d19397d1cd7a9f4f8a75e9cc4acd07181d86/68747470733a2f2f6b6f6d617265762e636f6d2f67687076632f3f757365726e616d653d7072696e63652d6d326867616d65727a266c6162656c3d50726f66696c652b566965777326636f6c6f723d613738626661267374796c653d666c61742d737175617265"
$totalRequests = 1000
$concurrent    = 100
$successCount  = 0
$failCount     = 0

Write-Host ""
Write-Host "============================================" -ForegroundColor Cyan
Write-Host "  Profile Views Request Sender" -ForegroundColor Cyan
Write-Host "============================================" -ForegroundColor Cyan
Write-Host "Target URL : $url" -ForegroundColor Yellow
Write-Host "Total Req  : $totalRequests" -ForegroundColor Yellow
Write-Host "Concurrent : $concurrent" -ForegroundColor Yellow
Write-Host "============================================" -ForegroundColor Cyan
Write-Host ""

# Max out connection limits
[System.Net.ServicePointManager]::DefaultConnectionLimit = [int]::MaxValue
[System.Net.ServicePointManager]::MaxServicePointIdleTime = 500
[System.Net.ServicePointManager]::Expect100Continue = $false
[System.Net.ServicePointManager]::UseNagleAlgorithm = $false

Add-Type -AssemblyName System.Net.Http
$handler = New-Object System.Net.Http.HttpClientHandler
$handler.AllowAutoRedirect = $true
$handler.MaxConnectionsPerServer = [int]::MaxValue
$handler.AutomaticDecompression = [System.Net.DecompressionMethods]::None
$client  = New-Object System.Net.Http.HttpClient($handler)
$client.Timeout = [TimeSpan]::FromSeconds(15)
$client.DefaultRequestHeaders.Add("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36")
$client.DefaultRequestHeaders.Add("Accept", "*/*")
$client.DefaultRequestHeaders.Add("Connection", "keep-alive")

$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
$nextReport = 100

for ($i = 0; $i -lt $totalRequests; $i += $concurrent) {
    $batch = [Math]::Min($concurrent, $totalRequests - $i)

    $tasks = New-Object 'System.Threading.Tasks.Task[System.Net.Http.HttpResponseMessage][]' $batch
    for ($j = 0; $j -lt $batch; $j++) {
        $tasks[$j] = $client.GetAsync($url)
    }

    $results = [System.Threading.Tasks.Task]::WhenAll($tasks).Result
    foreach ($resp in $results) {
        if ($resp.IsSuccessStatusCode) {
            [System.Threading.Interlocked]::Increment([ref]$successCount)
        } else {
            [System.Threading.Interlocked]::Increment([ref]$failCount)
        }
        $resp.Dispose()
    }

    $sent = $i + $batch
    if ($sent -ge $nextReport) {
        $elapsed = [math]::Round($stopwatch.Elapsed.TotalSeconds, 1)
        $percent = [math]::Round(($sent / $totalRequests) * 100, 1)
        $rps     = [math]::Round($sent / [Math]::Max($elapsed, 0.1), 1)
        Write-Host "[$percent%] $sent / $totalRequests  |  OK: $successCount  FAIL: $failCount  |  ${elapsed}s  ~${rps} req/s" -ForegroundColor Green
        $nextReport += 100
    }
}

$stopwatch.Stop()
$totalTime = [math]::Round($stopwatch.Elapsed.TotalSeconds, 2)

Write-Host ""
Write-Host "============================================" -ForegroundColor Cyan
Write-Host "  DONE!" -ForegroundColor Green
Write-Host "  Total Requests : $totalRequests"
Write-Host "  Success        : $successCount" -ForegroundColor Green
Write-Host "  Failed         : $failCount"    -ForegroundColor Red
Write-Host "  Time Taken     : ${totalTime}s"
Write-Host "============================================" -ForegroundColor Cyan
Write-Host ""

$client.Dispose()
