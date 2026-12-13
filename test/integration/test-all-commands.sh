#!/bin/bash

# DevCompass - Complete Command Test Suite
# Tests ALL commands across multiple projects

set -e

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/isolate-home.sh"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
MAGENTA='\033[0;35m'
NC='\033[0m'

# Counters
TOTAL_TESTS=0
PASSED_TESTS=0
FAILED_TESTS=0

# Test result tracking
declare -a FAILED_COMMANDS

# Helper functions
test_command() {
  local test_name="$1"
  local command="$2"
  local project="$3"
  
  TOTAL_TESTS=$((TOTAL_TESTS + 1))
  
  echo -e "${CYAN}Testing: ${test_name}${NC}"
  echo -e "${BLUE}Command: ${command}${NC}"
  
  if [ -n "$project" ]; then
    cd "$project"
  fi
  
  if eval "$command" > /dev/null 2>&1; then
    echo -e "${GREEN}✓ PASS${NC}"
    PASSED_TESTS=$((PASSED_TESTS + 1))
  else
    echo -e "${RED}✗ FAIL${NC}"
    FAILED_TESTS=$((FAILED_TESTS + 1))
    FAILED_COMMANDS+=("$test_name")
  fi
  
  if [ -n "$project" ]; then
    cd - > /dev/null
  fi
  
  echo ""
}

echo "╔════════════════════════════════════════════════════════════╗"
echo "║  DevCompass - Complete Command Test Suite          ║"
echo "║  Testing ALL commands across multiple projects            ║"
echo "╚════════════════════════════════════════════════════════════╝"
echo ""

# ============================================================
# PHASE 1: Basic Commands (No Project Required)
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 1: Basic Commands${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

test_command "Version Check" "devcompass --version" ""
test_command "Help Command" "devcompass --help" ""

# ============================================================
# PHASE 2: LLM Commands
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 2: LLM Provider Management${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

test_command "LLM List Providers" "devcompass llm list" ""
if curl -s http://localhost:11434/api/tags > /dev/null 2>&1; then
  test_command "LLM Add Local Provider" "devcompass llm add --provider local --model qwen2.5:0.5b --base-url http://localhost:11434" ""
  test_command "LLM Test Provider" "devcompass llm test local" ""
  devcompass llm remove local > /dev/null 2>&1 || true
else
  echo -e "${YELLOW}⚠️  Ollama not running - skipping live LLM add/test checks${NC}"
  echo ""
fi

# ============================================================
# PHASE 3: Project 1 - Simple (Healthy)
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 3: Project 1 - Simple (Healthy Project)${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

PROJECT1="test/project1-simple"

test_command "P1: Basic Analyze" "devcompass analyze" "$PROJECT1"
test_command "P1: Deep Analyze" "devcompass analyze --deep" "$PROJECT1"
test_command "P1: JSON Output" "devcompass analyze --json" "$PROJECT1"
test_command "P1: CI Mode (Pass)" "devcompass analyze --ci --threshold 7.0" "$PROJECT1"
test_command "P1: Graph Generation" "devcompass graph" "$PROJECT1"
test_command "P1: Graph - Force Layout" "devcompass graph --layout force --output force-graph.html" "$PROJECT1"
test_command "P1: Graph - JSON Export" "devcompass graph --format json --output graph.json" "$PROJECT1"
test_command "P1: Fix Preview" "devcompass fix --preview" "$PROJECT1"
test_command "P1: History List" "devcompass history list" "$PROJECT1"
test_command "P1: Snapshot List" "devcompass snapshot list" "$PROJECT1"

# Test AI if Ollama is running
if curl -s http://localhost:11434/api/tags > /dev/null 2>&1; then
  test_command "P1: AI Ask" "echo 'What is my health score?' | timeout 30 devcompass ai ask" "$PROJECT1"
fi

# ============================================================
# PHASE 4: Project 2 - Vulnerable
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 4: Project 2 - Vulnerable${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

PROJECT2="test/project2-vulnerable"

test_command "P2: Analyze Vulnerable" "devcompass analyze" "$PROJECT2"
test_command "P2: Graph Vulnerable Filter" "devcompass graph --filter vulnerable --output vuln-graph.html" "$PROJECT2"
test_command "P2: Fix Preview" "devcompass fix --preview" "$PROJECT2"
test_command "P2: Backup List" "devcompass backup list" "$PROJECT2"

# ============================================================
# PHASE 5: Project 3 - Outdated
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 5: Project 3 - Outdated${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

PROJECT3="test/project3-outdated"

test_command "P3: Analyze Outdated" "devcompass analyze" "$PROJECT3"
test_command "P3: Graph Outdated Filter" "devcompass graph --filter outdated --output outdated-graph.html" "$PROJECT3"
test_command "P3: Fix Safe Preview" "devcompass fix --preview" "$PROJECT3"

# ============================================================
# PHASE 6: Project 4 - Complex
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 6: Project 4 - Complex${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

PROJECT4="test/project4-complex"

test_command "P4: Analyze Complex" "devcompass analyze --deep" "$PROJECT4"
test_command "P4: Graph - All Layouts" "devcompass graph --output complex-graph.html" "$PROJECT4"
# project4-complex deliberately carries real, serious issues (a critical
# vulnerability among 21 total), so its health score is legitimately near 0 —
# a threshold of 8.0 was never realistic here. The meaningful assertion is
# that CI mode actually catches that and exits non-zero, not that it passes.
test_command "P4: CI Mode Correctly Fails on Low Health (Threshold 8)" "! devcompass analyze --ci --threshold 8.0" "$PROJECT4"
test_command "P4: Timeline" "devcompass timeline --days 30" "$PROJECT4"

# ============================================================
# PHASE 7: Project 5 - Deprecated
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 7: Project 5 - Deprecated${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

PROJECT5="test/project5-deprecated"

test_command "P5: Analyze Deprecated" "devcompass analyze" "$PROJECT5"
test_command "P5: Graph Deprecated Filter" "devcompass graph --filter deprecated --output deprecated-graph.html" "$PROJECT5"
test_command "P5: Fix All Preview" "devcompass fix --all --preview" "$PROJECT5"

# ============================================================
# PHASE 8: Cross-Project Commands
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 8: Cross-Project Commands${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

cd "$PROJECT1"
test_command "History Summary" "devcompass history summary" ""
test_command "History Stats" "devcompass history stats" ""

# Check if snapshots exist for comparison
SNAPSHOT_COUNT=$(devcompass snapshot list 2>/dev/null | grep -c "Snapshot" || true)
if [ "$SNAPSHOT_COUNT" -ge 2 ]; then
  test_command "Compare Snapshots" "devcompass compare 1 2" ""
fi

cd - > /dev/null

# ============================================================
# PHASE 9: Read-Only Project & User-Home Cache Check (v5)
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 9: Read-Only Analysis & User-Home Cache${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

cd "$PROJECT1"

# v5 analysis does not create .devcompass/ inside scanned projects; graphs are
# written explicitly when `devcompass graph` is run, and caches live in $DEVCOMPASS_HOME.
DEVCOMPASS_CACHE_DIR="${DEVCOMPASS_HOME:-$HOME/.devcompass}/cache"
if [ -d "$DEVCOMPASS_CACHE_DIR" ]; then
  echo -e "${GREEN}✓ User cache directory exists at $DEVCOMPASS_CACHE_DIR${NC}"
else
  echo -e "${YELLOW}⚠️  User cache directory not created yet ($DEVCOMPASS_CACHE_DIR)${NC}"
fi
if [ -f ".devcompass/graphs/simple-graph.html" ]; then
  echo -e "${GREEN}✓ Explicit graph output saved under .devcompass/graphs/simple-graph.html${NC}"
else
  echo -e "${YELLOW}⚠️  .devcompass/graphs/simple-graph.html not found${NC}"
fi

cd - > /dev/null
echo ""

# ============================================================
# PHASE 10: Clean Command Test (if exists)
# ============================================================
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${MAGENTA}PHASE 10: Clean Command${NC}"
echo -e "${MAGENTA}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""

cd "$PROJECT1"

# Check if clean command exists
if devcompass --help 2>&1 | grep -q "clean"; then
  test_command "Clean - Show Summary" "devcompass clean" ""
  test_command "Clean - Temp Only" "devcompass clean --temp --force" ""
else
  echo -e "${YELLOW}⚠️  Clean command not implemented yet${NC}"
  echo ""
fi

cd - > /dev/null

# ============================================================
# FINAL SUMMARY
# ============================================================
echo ""
echo -e "${MAGENTA}╔════════════════════════════════════════════════════════════╗${NC}"
echo -e "${MAGENTA}║                    TEST SUMMARY                            ║${NC}"
echo -e "${MAGENTA}╚════════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "${CYAN}Total Tests:${NC}    $TOTAL_TESTS"
echo -e "${GREEN}Passed:${NC}         $PASSED_TESTS"
echo -e "${RED}Failed:${NC}         $FAILED_TESTS"
echo ""

if [ $FAILED_TESTS -gt 0 ]; then
  echo -e "${RED}Failed Commands:${NC}"
  for cmd in "${FAILED_COMMANDS[@]}"; do
    echo -e "  ${RED}✗${NC} $cmd"
  done
  echo ""
fi

# Calculate success rate
SUCCESS_RATE=$(awk "BEGIN {printf \"%.1f\", ($PASSED_TESTS/$TOTAL_TESTS)*100}")
echo -e "${CYAN}Success Rate:${NC}   ${SUCCESS_RATE}%"
echo ""

# Final status
if [ $FAILED_TESTS -eq 0 ]; then
  echo -e "${GREEN}╔════════════════════════════════════════════════════════════╗${NC}"
  echo -e "${GREEN}║  ✓ ALL TESTS PASSED! DevCompass is working!        ║${NC}"
  echo -e "${GREEN}╚════════════════════════════════════════════════════════════╝${NC}"
  exit 0
else
  echo -e "${YELLOW}╔════════════════════════════════════════════════════════════╗${NC}"
  echo -e "${YELLOW}║  ⚠️  Some tests failed. Check the output above.            ║${NC}"
  echo -e "${YELLOW}╚════════════════════════════════════════════════════════════╝${NC}"
  exit 1
fi