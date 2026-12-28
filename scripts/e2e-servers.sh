# Sourced by the scripts that start servers for the end-to-end tests.

# Each background command gets a process group of its own, so that stop_server
# also stops the children of npm and npx, which can outlive them. Such a group
# stops when it reads the terminal, so give it an empty input.
set -m

# refuse_taken <name> <port>: the tests must not run against another server.
refuse_taken() {
  if (exec 3<> "/dev/tcp/localhost/$2") 2>/dev/null; then
    echo "Port $2 for $1 is already in use. Stop whatever listens there or pick another port." >&2
    exit 1
  fi
}

require_running() {
  if ! kill -0 "$2" 2>/dev/null; then
    echo "$1 exited unexpectedly." >&2
    exit 1
  fi
}

# wait_ready <name> <pid> <url> <seconds>
wait_ready() {
  local deadline=$((SECONDS + $4))
  echo "Waiting for $1 at $3..."
  while true; do
    require_running "$1" "$2"
    if curl -sf "$3" > /dev/null 2>&1; then
      echo "$1 is ready."
      return
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "$1 did not become ready within $4 seconds." >&2
      exit 1
    fi
    sleep 0.5
  done
}

# stop_server <name> <pid>: returns when the whole group is gone, so its port is free.
stop_server() {
  if [ -z "$2" ]; then return; fi
  echo "Stopping $1 (PID $2)..."
  kill -- "-$2" 2>/dev/null || true
  local deadline=$((SECONDS + 15))
  while kill -0 -- "-$2" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "$1 did not stop within 15 seconds, killing it." >&2
      kill -KILL -- "-$2" 2>/dev/null || true
      deadline=$((SECONDS + 15))
    fi
    sleep 0.1
  done
  wait "$2" 2>/dev/null || true
}
