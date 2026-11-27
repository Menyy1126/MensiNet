#!/usr/bin/env bash
set -euo pipefail
cmake -S backend -B build -DCMAKE_BUILD_TYPE=Debug
cmake --build build -j"$(nproc)"
