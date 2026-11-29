#!/usr/bin/env bash
# Regression tests for .github/workflows/release.yml:
#   1. registry_live fails loudly (exit != 0) with error annotation + summary on
#      timeout, and every post-verify step is guarded on
#      steps.registry_live.outputs.live == 'true'.
#   2. verify splits TAG_EXISTS from NPM_HAS:
#        - TAG_EXISTS=true                    -> fast-path skip, should_publish=false
#        - TAG_EXISTS=false && NPM_HAS=false  -> full publish
#        - TAG_EXISTS=false && NPM_HAS=true   -> finalize-only (skip npm build/publish,
#                                                run verification + MCP sync + GH release)
#   3. The GitHub release tarball step downloads the verified npm tarball so it
#      works identically in fresh-publish and finalize-only modes.

set -euo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
WORKFLOW_PATH="$ROOT_DIR/.github/workflows/release.yml"
TEST_DIR=$(mktemp -d)
trap 'rm -rf "$TEST_DIR"' EXIT

WORKFLOW_JSON="$TEST_DIR/release.json"
MOCK_BIN="$TEST_DIR/bin"
STATE_DIR="$TEST_DIR/state"
SCRIPTS_DIR="$TEST_DIR/scripts"
mkdir -p "$MOCK_BIN" "$STATE_DIR" "$SCRIPTS_DIR"

# Parse YAML to JSON (prefer PyYAML, fall back to Ruby stdlib YAML).
if python3 -c 'import yaml' >/dev/null 2>&1; then
  python3 - "$WORKFLOW_PATH" "$WORKFLOW_JSON" <<'PY'
import json, sys, yaml
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = yaml.safe_load(fh)
with open(sys.argv[2], "w", encoding="utf-8") as out:
    json.dump(data, out)
PY
elif command -v ruby >/dev/null 2>&1; then
  ruby -ryaml -rjson -e 'File.write(ARGV[1], JSON.generate(YAML.load_file(ARGV[0])))' "$WORKFLOW_PATH" "$WORKFLOW_JSON"
else
  echo "FAIL: neither python3 PyYAML nor ruby is available to parse $WORKFLOW_PATH" >&2
  exit 1
fi

# Structural assertions on verify/publish jobs and extraction of step scripts.
python3 - "$WORKFLOW_JSON" "$SCRIPTS_DIR" <<'PY'
import json, os, sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    wf = json.load(fh)

scripts_dir = sys.argv[2]
jobs = wf["jobs"]
verify = jobs["verify"]
publish = jobs["publish"]

# 1. verify outputs must expose npm_has, tag_exists, should_publish
v_outputs = verify.get("outputs", {})
assert v_outputs.get("npm_has") == "${{ steps.read.outputs.npm_has }}", (
    f"Expected verify.outputs.npm_has to forward steps.read.outputs.npm_has, got {v_outputs.get('npm_has')!r}"
)
assert v_outputs.get("tag_exists") == "${{ steps.read.outputs.tag_exists }}", (
    f"Expected verify.outputs.tag_exists to forward steps.read.outputs.tag_exists, got {v_outputs.get('tag_exists')!r}"
)
assert v_outputs.get("should_publish") == "${{ steps.read.outputs.should_publish }}", (
    f"Expected verify.outputs.should_publish to forward steps.read.outputs.should_publish, got {v_outputs.get('should_publish')!r}"
)

# 2. Extract verify fast_path and read scripts
v_steps_by_id = {s.get("id"): s for s in verify["steps"] if s.get("id")}
for sid in ("fast_path", "read"):
    assert sid in v_steps_by_id, f"Missing verify step id={sid}"
    with open(os.path.join(scripts_dir, f"{sid}.sh"), "w", encoding="utf-8") as out:
        out.write(v_steps_by_id[sid]["run"])

# 3. publish setup ordering: pnpm/action-setup must stay unconditional before setup-node (cache: pnpm),
#    followed by unconditional publish_npm_check before any build/publish step
p_steps = publish["steps"]
pnpm_idx = next((i for i, s in enumerate(p_steps) if str(s.get("uses", "")).startswith("pnpm/action-setup@")), None)
node_idx = next((i for i, s in enumerate(p_steps) if str(s.get("uses", "")).startswith("actions/setup-node@")), None)
npm_check_idx = next((i for i, s in enumerate(p_steps) if s.get("id") == "publish_npm_check"), None)
install_idx = next((i for i, s in enumerate(p_steps) if s.get("name") == "Install (mcp dep tree only)"), None)
assert pnpm_idx is not None and node_idx is not None, "Expected pnpm/action-setup and actions/setup-node in publish"
assert pnpm_idx < node_idx, "pnpm/action-setup must precede actions/setup-node"
assert "if" not in p_steps[pnpm_idx], f"pnpm/action-setup must be unconditional, got if={p_steps[pnpm_idx].get('if')!r}"
assert "if" not in p_steps[node_idx], f"actions/setup-node must be unconditional, got if={p_steps[node_idx].get('if')!r}"
assert npm_check_idx is not None, "Missing publish step id=publish_npm_check"
assert install_idx is not None, "Missing publish step Install (mcp dep tree only)"
assert node_idx < npm_check_idx < install_idx, (
    f"Expected publish_npm_check between setup-node ({node_idx}) and install ({install_idx}), got {npm_check_idx}"
)
assert "if" not in p_steps[npm_check_idx], (
    f"publish_npm_check must be unconditional, got if={p_steps[npm_check_idx].get('if')!r}"
)
with open(os.path.join(scripts_dir, "publish_npm_check.sh"), "w", encoding="utf-8") as out:
    out.write(p_steps[npm_check_idx]["run"])

# 4. npm build + publish steps must be gated on BOTH needs.verify.outputs.npm_has != 'true'
#    AND steps.publish_npm_check.outputs.npm_has != 'true' (so GitHub's "Re-run failed jobs"
#    also skips npm publish when verify's cached npm_has is stale).
npm_publish_steps = [
    "Install (mcp dep tree only)",
    "Build mcp's workspace deps",
    "Apply promoted stable version",
    "Clean + rebuild MCP package (publish prerequisite)",
    "Ensure npm supports OIDC trusted publishing",
    "Publish to npm",
]
p_steps_by_name = {s.get("name"): s for s in p_steps if s.get("name")}
for name in npm_publish_steps:
    assert name in p_steps_by_name, f"Missing publish step {name!r}"
    cond = str(p_steps_by_name[name].get("if", ""))
    assert "needs.verify.outputs.npm_has != 'true'" in cond, (
        f"Expected publish step {name!r} to require needs.verify.outputs.npm_has != 'true', got if={cond!r}"
    )
    assert "steps.publish_npm_check.outputs.npm_has != 'true'" in cond, (
        f"Expected publish step {name!r} to require steps.publish_npm_check.outputs.npm_has != 'true', got if={cond!r}"
    )

promo_cond = str(p_steps_by_name["Apply promoted stable version"].get("if", ""))
assert "needs.verify.outputs.is_promotion == 'true'" in promo_cond, (
    f"Expected Apply promoted stable version to keep is_promotion guard, got if={promo_cond!r}"
)

# 5. registry_live must be unconditional and every subsequent step must require
#    steps.registry_live.outputs.live == 'true'
reg_idx = next((i for i, s in enumerate(p_steps) if s.get("id") == "registry_live"), None)
assert reg_idx is not None, "Missing publish step id=registry_live"
assert "if" not in p_steps[reg_idx], f"registry_live must run in both fresh and finalize-only modes, got if={p_steps[reg_idx].get('if')!r}"

with open(os.path.join(scripts_dir, "registry_live.sh"), "w", encoding="utf-8") as out:
    out.write(p_steps[reg_idx]["run"])

post_verify_steps = p_steps[reg_idx + 1 :]
expected_post_verify = [
    "Publish to MCP registry (github.com/mcp)",
    'Verify tarball contents (case "connect" sentinel)',
    "Verify dist-tag points at this version",
    "Canonical install verification",
    "Download verified release tarball for GitHub",
    "Create GitHub release",
    "Summary",
]
actual_post_verify = [s.get("name") for s in post_verify_steps]
assert actual_post_verify == expected_post_verify, (
    f"Unexpected post-verify steps.\nExpected: {expected_post_verify}\nActual:   {actual_post_verify}"
)

for step in post_verify_steps:
    cond = str(step.get("if", ""))
    assert "steps.registry_live.outputs.live == 'true'" in cond, (
        f"Post-verify step {step.get('name')!r} missing steps.registry_live.outputs.live == 'true' guard; got if={cond!r}"
    )

# 6. Extract GitHub tarball step and verify it downloads the npm tarball instead of running npm pack
tarball_step = p_steps_by_name["Download verified release tarball for GitHub"]
assert "npm pack" not in tarball_step["run"], "GitHub release tarball step must download the verified npm tarball, not run npm pack"
assert "https://registry.npmjs.org/@trusty-squire/mcp/-/mcp-$V.tgz" in tarball_step["run"], (
    "GitHub release tarball step must download from https://registry.npmjs.org/@trusty-squire/mcp/-/mcp-$V.tgz"
)
with open(os.path.join(scripts_dir, "download_tarball.sh"), "w", encoding="utf-8") as out:
    out.write(tarball_step["run"])

print("YAML structure and step guards: OK")
PY

# Stubs for git, npm, sleep, curl
cat >"$MOCK_BIN/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "rev-parse" ]]; then
  if [[ "${MOCK_TAG_EXISTS:-false}" == "true" ]]; then
    echo "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
    exit 0
  fi
  exit 1
fi
exit 64
EOF

cat >"$MOCK_BIN/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "view" ]]; then
  case "${MOCK_NPM_MODE:-missing}" in
    present)
      echo "${MOCK_NPM_VERSION:-1.2.5}"
      exit 0
      ;;
    empty-ok)
      exit 0
      ;;
    missing)
      exit 1
      ;;
    live-on-second)
      count=0
      if [[ -f "$STATE_DIR/npm-view-count" ]]; then
        count=$(<"$STATE_DIR/npm-view-count")
      fi
      count=$((count + 1))
      echo "$count" >"$STATE_DIR/npm-view-count"
      if [[ "$count" -ge 2 ]]; then
        echo "${MOCK_NPM_VERSION:-1.2.5}"
      fi
      exit 0
      ;;
    *)
      exit 65
      ;;
  esac
fi
exit 64
EOF

cat >"$MOCK_BIN/sleep" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "sleep ${1:-}" >>"$STATE_DIR/sleep-calls"
EOF

cat >"$MOCK_BIN/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
URL=""
OUT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o)
      OUT="$2"
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      URL="$1"
      shift
      ;;
  esac
done
echo "$URL" >"$STATE_DIR/curl-url"
printf 'verified-npm-tarball-bytes' >"$OUT"
EOF

chmod +x "$MOCK_BIN/git" "$MOCK_BIN/npm" "$MOCK_BIN/sleep" "$MOCK_BIN/curl"

assert_kv() {
  local file=$1 key=$2 expected=$3 label=$4
  local actual
  actual=$(awk -F= -v k="$key" '$1 == k { v = substr($0, length(k) + 2) } END { print v }' "$file")
  if [[ "$actual" != "$expected" ]]; then
    echo "FAIL ($label): expected $key='$expected', got '$actual'" >&2
    cat "$file" >&2
    exit 1
  fi
}

run_decision_case() {
  local label=$1 tag_exists=$2 npm_mode=$3 version=$4 is_promo=$5
  local exp_already=$6 exp_tag=$7 exp_npm=$8 exp_should=$9

  local fp_out="$TEST_DIR/fp-${label}.out"
  local rd_out="$TEST_DIR/rd-${label}.out"
  : >"$fp_out"
  : >"$rd_out"

  PATH="$MOCK_BIN:$PATH" \
    MOCK_TAG_EXISTS="$tag_exists" \
    MOCK_NPM_MODE="$npm_mode" \
    MOCK_NPM_VERSION="$version" \
    VERSION="$version" \
    GITHUB_OUTPUT="$fp_out" \
    bash "$SCRIPTS_DIR/fast_path.sh" >/dev/null

  assert_kv "$fp_out" "already_released" "$exp_already" "$label/fast_path"

  PATH="$MOCK_BIN:$PATH" \
    MOCK_TAG_EXISTS="$tag_exists" \
    MOCK_NPM_MODE="$npm_mode" \
    MOCK_NPM_VERSION="$version" \
    VERSION="$version" \
    IS_PROMOTION="$is_promo" \
    GITHUB_REF_NAME="main" \
    GITHUB_OUTPUT="$rd_out" \
    bash "$SCRIPTS_DIR/read.sh" >/dev/null

  assert_kv "$rd_out" "tag_exists" "$exp_tag" "$label/read"
  assert_kv "$rd_out" "npm_has" "$exp_npm" "$label/read"
  assert_kv "$rd_out" "should_publish" "$exp_should" "$label/read"
}

# Case 1a: TAG_EXISTS=true && NPM_HAS=true -> fast-path skip, should_publish=false
run_decision_case "tag-and-npm" "true" "present" "1.2.5-rc.1" "false" "true" "true" "true" "false"

# Case 1b: TAG_EXISTS=true && NPM_HAS=false -> fast-path skip, should_publish=false
run_decision_case "tag-only" "true" "missing" "1.2.5" "true" "true" "true" "false" "false"

# Case 2: TAG_EXISTS=false && NPM_HAS=false -> full publish
run_decision_case "fresh-publish" "false" "missing" "1.2.5" "true" "false" "false" "false" "true"

# Case 2b: npm view exits 0 with empty stdout -> treated as NPM_HAS=false
run_decision_case "empty-npm-view" "false" "empty-ok" "1.2.5" "true" "false" "false" "false" "true"

# Case 3: TAG_EXISTS=false && NPM_HAS=true -> finalize-only (not fast-path skipped, should_publish=true, npm_has=true)
run_decision_case "finalize-only" "false" "present" "1.2.5" "true" "false" "false" "true" "true"

echo "Decision state combinations (TAG_EXISTS / NPM_HAS): OK"

# In-job publish_npm_check: covers GitHub "Re-run failed jobs" where verify's
# cached npm_has=false is stale while npm now serves the version.
run_publish_npm_check_case() {
  local label=$1 verify_npm_has=$2 npm_mode=$3 version=$4 expected=$5
  local out="$TEST_DIR/pnc-${label}.out"
  : >"$out"

  PATH="$MOCK_BIN:$PATH" \
    MOCK_NPM_MODE="$npm_mode" \
    MOCK_NPM_VERSION="$version" \
    V="$version" \
    VERIFY_NPM_HAS="$verify_npm_has" \
    GITHUB_OUTPUT="$out" \
    bash "$SCRIPTS_DIR/publish_npm_check.sh" >/dev/null

  assert_kv "$out" "npm_has" "$expected" "publish_npm_check/$label"
}

run_publish_npm_check_case "rerun-failed-jobs-stable" "false" "present" "1.2.5" "true"
run_publish_npm_check_case "rerun-failed-jobs-rc" "false" "present" "1.2.5-rc.1" "true"
run_publish_npm_check_case "fresh-missing" "false" "missing" "1.2.5" "false"
run_publish_npm_check_case "fresh-empty-ok" "false" "empty-ok" "1.2.5" "false"
run_publish_npm_check_case "verify-already-true" "true" "missing" "1.2.5" "true"

echo "In-job publish_npm_check (Re-run failed jobs recovery): OK"

# Registry live timeout path: must exit non-zero, set live=false, emit ::error and summary
rm -f "$STATE_DIR"/*
TIMEOUT_OUT="$TEST_DIR/timeout.out"
TIMEOUT_SUMMARY="$TEST_DIR/timeout.summary"
: >"$TIMEOUT_OUT"
: >"$TIMEOUT_SUMMARY"

set +e
TIMEOUT_LOG=$(PATH="$MOCK_BIN:$PATH" \
  STATE_DIR="$STATE_DIR" \
  MOCK_NPM_MODE="empty-ok" \
  V="1.2.5" \
  TAG="latest" \
  GITHUB_OUTPUT="$TIMEOUT_OUT" \
  GITHUB_STEP_SUMMARY="$TIMEOUT_SUMMARY" \
  bash "$SCRIPTS_DIR/registry_live.sh" 2>&1)
TIMEOUT_STATUS=$?
set -e

if [[ $TIMEOUT_STATUS -eq 0 ]]; then
  echo "FAIL: Expected registry_live timeout path to exit non-zero" >&2
  printf '%s\n' "$TIMEOUT_LOG" >&2
  exit 1
fi

assert_kv "$TIMEOUT_OUT" "live" "false" "registry_live/timeout"

if [[ "$(wc -l <"$STATE_DIR/sleep-calls")" != "120" ]]; then
  echo "FAIL: Expected 120 poll attempts (20min window), got $(wc -l <"$STATE_DIR/sleep-calls")" >&2
  exit 1
fi

if [[ "$TIMEOUT_LOG" != *"::error "* ]]; then
  echo "FAIL: Expected ::error annotation on registry_live timeout" >&2
  printf '%s\n' "$TIMEOUT_LOG" >&2
  exit 1
fi

if [[ "$TIMEOUT_LOG" != *"No git tag or GitHub release was created"* ]]; then
  echo "FAIL: Expected timeout error annotation to state no tag/release was created" >&2
  printf '%s\n' "$TIMEOUT_LOG" >&2
  exit 1
fi

SUMMARY_TEXT=$(<"$TIMEOUT_SUMMARY")
if [[ "$SUMMARY_TEXT" != *"npm **accepted**"* ]] \
  || [[ "$SUMMARY_TEXT" != *"No git tag or GitHub release was created"* ]] \
  || [[ "$SUMMARY_TEXT" != *"re-run"* ]]; then
  echo "FAIL: Expected step summary to explain accepted upload, no tag/release, and re-run instructions" >&2
  printf '%s\n' "$SUMMARY_TEXT" >&2
  exit 1
fi

echo "registry_live timeout path: OK"

# Registry live success path: exits 0 and sets live=true once npm view serves version
rm -f "$STATE_DIR"/*
LIVE_OUT="$TEST_DIR/live.out"
LIVE_SUMMARY="$TEST_DIR/live.summary"
: >"$LIVE_OUT"
: >"$LIVE_SUMMARY"

PATH="$MOCK_BIN:$PATH" \
  STATE_DIR="$STATE_DIR" \
  MOCK_NPM_MODE="live-on-second" \
  MOCK_NPM_VERSION="1.2.5" \
  V="1.2.5" \
  TAG="latest" \
  GITHUB_OUTPUT="$LIVE_OUT" \
  GITHUB_STEP_SUMMARY="$LIVE_SUMMARY" \
  bash "$SCRIPTS_DIR/registry_live.sh" >/dev/null

assert_kv "$LIVE_OUT" "live" "true" "registry_live/success"

if [[ "$(wc -l <"$STATE_DIR/sleep-calls")" != "1" ]]; then
  echo "FAIL: Expected 1 sleep between attempt 1 and attempt 2, got $(wc -l <"$STATE_DIR/sleep-calls")" >&2
  exit 1
fi

if [[ -s "$LIVE_SUMMARY" ]]; then
  echo "FAIL: Expected no timeout summary when registry_live succeeds" >&2
  exit 1
fi

echo "registry_live success path: OK"

# GitHub release tarball step: works cleanly in a bare checkout (finalize-only mode)
rm -f "$STATE_DIR"/*
WORK_DIR="$TEST_DIR/finalize-checkout"
mkdir -p "$WORK_DIR/apps/mcp"

(
  cd "$WORK_DIR"
  PATH="$MOCK_BIN:$PATH" \
    STATE_DIR="$STATE_DIR" \
    V="1.2.5" \
    bash "$SCRIPTS_DIR/download_tarball.sh" >/dev/null
)

if [[ "$(<"$STATE_DIR/curl-url")" != "https://registry.npmjs.org/@trusty-squire/mcp/-/mcp-1.2.5.tgz" ]]; then
  echo "FAIL: Unexpected tarball download URL: $(<"$STATE_DIR/curl-url")" >&2
  exit 1
fi

if [[ ! -s "$WORK_DIR/apps/mcp/trusty-squire-mcp-1.2.5.tgz" ]]; then
  echo "FAIL: Expected non-empty apps/mcp/trusty-squire-mcp-1.2.5.tgz" >&2
  exit 1
fi

echo "release-workflow guards and finalize-only mode: OK"
