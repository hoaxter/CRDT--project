@echo off
REM ============================================================
REM  CRDT State Replication Script for Windows
REM  Fetches state from each node, pushes to all other nodes
REM ============================================================

setlocal enabledelayedexpansion

set NODES=http://localhost:3000 http://localhost:3001 http://localhost:3002

echo === CRDT Replication Script ===
echo.

REM Step 1: Fetch state from all nodes and save to temp files
set IDX=0
for %%N in (%NODES%) do (
    set /a IDX+=1
    echo Fetching state from %%N ...
    curl -s -o "%~dp0state_!IDX!.json" "%%N/state" 2>nul
    if !errorlevel! equ 0 (
        echo   OK: saved to state_!IDX!.json
    ) else (
        echo   FAILED: %%N unreachable
        del "%~dp0state_!IDX!.json" 2>nul
    )
)

echo.

REM Step 2: Push each node's state to all other nodes
set SRC_IDX=0
for %%S in (%NODES%) do (
    set /a SRC_IDX+=1
    if exist "%~dp0state_!SRC_IDX!.json" (
        set DST_IDX=0
        for %%D in (%NODES%) do (
            set /a DST_IDX+=1
            if not "%%S"=="%%D" (
                echo Syncing state_!SRC_IDX!.json to %%D ...
                curl -s -X POST "%%D/sync" -H "Content-Type: application/json" -d @"%~dp0state_!SRC_IDX!.json" >nul 2>&1
                if !errorlevel! equ 0 (
                    echo   OK
                ) else (
                    echo   FAILED
                )
            )
        )
    )
)

echo.

REM Step 3: Show final state
echo === Final State ===
for %%N in (%NODES%) do (
    echo.
    echo %%N:
    curl -s "%%N/state" 2>nul
    echo.
)

REM Cleanup
for /L %%i in (1,1,3) do del "%~dp0state_%%i.json" 2>nul

echo.
echo === Replication Complete ===
pause
