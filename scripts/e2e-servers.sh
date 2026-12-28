# Sourced by the scripts that start servers for the end-to-end tests.

# Each background command gets a process group of its own, so that stop_servers
# also stops the children of npm and npx, which can outlive them. Such a group
# stops when it reads the terminal, so give it an empty input.
set -m

# refuse_taken <name> <port>
refuse_taken() {
  if (exec 3<> "/dev/tcp/localhost/$2") 2>/dev/null; then
    echo "Port $2 for $1 is already in use. Stop whatever listens there or pick another port." >&2
    exit 1
  fi
}

# holds_port <pid> <port>: whether <pid> runs and its group listens on the port,
# so that the tests never run against another server.
holds_port() {
  kill -0 "$1" 2>/dev/null && lsof -nP -a -g "$1" -iTCP:"$2" -sTCP:LISTEN > /dev/null
}

# wait_ready <name> <pid> <port> <path> <seconds>
wait_ready() {
  local url="http://localhost:$3$4" deadline=$((SECONDS + $5))
  echo "Waiting for $1 at $url..."
  while [ "$SECONDS" -lt "$deadline" ]; do
    if ! kill -0 "$2" 2>/dev/null; then
      echo "$1 exited unexpectedly." >&2
      exit 1
    fi
    if holds_port "$2" "$3" && curl -sf --max-time 5 "$url" > /dev/null; then
      echo "$1 is ready."
      return
    fi
    sleep 0.5
  done
  echo "$1 did not become ready within $5 seconds." >&2
  exit 1
}

# require_servers <pid> <port>...: for the moment before the tests, because a
# server can exit while the next one starts.
require_servers() {
  while [ "$#" -gt 0 ]; do
    if ! holds_port "$1" "$2"; then
      echo "The server on port $2 is gone." >&2
      exit 1
    fi
    shift 2
  done
}

# stop_servers <pid>...: returns when the groups are gone, so their ports are
# free. For an EXIT trap after `set +e`; it prints nothing before the servers
# are stopped, because writing to a closed terminal fails.
stop_servers() {
  local signal pid deadline live
  for signal in TERM KILL; do
    for pid in "$@"; do kill -s "$signal" -- "-$pid" 2>/dev/null; done
    deadline=$((SECONDS + 15))
    while [ "$SECONDS" -lt "$deadline" ]; do
      live=""
      for pid in "$@"; do
        if kill -0 -- "-$pid" 2>/dev/null; then live="$live $pid"; fi
      done
      if [ -z "$live" ]; then return; fi
      sleep 0.1
    done
  done
  echo "These process groups did not stop:$live" >&2
}
