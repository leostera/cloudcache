#!/usr/bin/env sh
set -eu
spock_cmd="${SPOCK:-spock}"
solver="${SPOCK_SOLVER:-z3}"
passed=0
for spec in specs/*.spock; do
  models=$(sed -n 's/^model \(fixed[A-Za-z0-9_]*\) {.*/\1/p' "$spec")
  for model in $models; do
    # Keep the original positive model in specs:check. Project only requirements
    # unsupported by induction; already invariant-only models need no wrapper.
    proof_model="proof_$model"
    if ! grep -q "^model $proof_model {" "$spec"; then
      proof_model="$model"
    fi
    "$spock_cmd" prove "$spec" --model "$proof_model" --solver "$solver"
    passed=$((passed + 1))
  done
done
printf 'All %d fixed-model invariant scopes proved inductively with %s.\n' "$passed" "$solver"
