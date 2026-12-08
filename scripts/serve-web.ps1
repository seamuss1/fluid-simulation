param(
  [int]$Port = 4173
)

python (Join-Path $PSScriptRoot "serve_web.py") --port $Port
