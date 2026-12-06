# All platforms

## Github Copilot CLI
copilot --yolo --disable-builtin-mcps --no-ask-user --silent --no-auto-update -p "/w-gitcommit"

## Claude Code
claude --dangerously-skip-permissions -p "/w-gitcommit" 

## Using agy (Google Antigravity CLI)
### Bash
agy --dangerously-skip-permissions --add-dir "$PWD" -p "/w-gitcommit"

### Windows
agy --dangerously-skip-permissions --add-dir "%CD%" -p "/w-gitcommit"

# Show last commit comment
git show -s --format=%B HEAD
 
 
 
 
 
 
# One-time bootstrap: create the persistent administrative session.
copilot --name=session-admin --yolo --disable-builtin-mcps --no-ask-user --silent --no-auto-update --no-remote-export -p "/ask Reply only: ready"

# Per w-gitcommit invocation.
$commitSessionId = [guid]::NewGuid().ToString()
$commitSessionName = "oneshot-{0:yyyyMMdd-HHmmss}-{1}" -f (Get-Date), $commitSessionId.Substring(0, 8)

copilot --session-id=$commitSessionId --name=$commitSessionName --yolo --disable-builtin-mcps --no-ask-user --silent --no-auto-update --no-remote-export -p "/w-gitcommit"
$gitCommitExitCode = $LASTEXITCODE

copilot --resume=session-admin --yolo --disable-builtin-mcps --no-ask-user --silent --no-auto-update --no-remote-export -p "/session delete $commitSessionId --force"
$cleanupExitCode = $LASTEXITCODE

if ($gitCommitExitCode -ne 0) {
    exit $gitCommitExitCode
}

exit $cleanupExitCode
