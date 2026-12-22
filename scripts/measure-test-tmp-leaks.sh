#!/bin/bash
# AIR-995. Measures what each core/split test file leaves in its temporary directory after a PASSING direct run.
# usage: scripts/measure-test-tmp-leaks.sh <outdir> [bare|wrapper]   (run from the repository root; 4 files at a time, 300 s limit per file)
# bare: `node tests/x.mjs` with TMPDIR/TMP/TEMP = a fresh empty per-file directory. wrapper: the same through `node --import ./tests/tmp-scope.mjs`.
# Output: <outdir>/results.txt (file rc entries kb; a final DONE) and names.txt (first 20 leftover names per file). Passing files' directories are deleted after measuring.
out=$(realpath -m "$1"); mode=${2:-bare}; mkdir -p "$out/t"; repo=$(pwd)
node -e "import('./scripts/test-classification.mjs').then(m=>{for(const[f,e]of Object.entries(m.FILES))if(e.suite==='core'||e.suite==='split')console.log(f)})" > "$out/files.txt"
run1(){ f=$1; repo=$2; out=$3; mode=$4; d=$out/t/$f; mkdir -p "$d"; cd "$repo"
 pre=""; [ "$mode" = wrapper ] && pre="--import ./tests/tmp-scope.mjs"
 timeout 300 env TMPDIR="$d" TMP="$d" TEMP="$d" node $pre tests/$f >"$d.log" 2>&1; rc=$?
 n=$(ls -A "$d" | wc -l); sz=$(du -sk "$d" | cut -f1)
 echo "$f rc=$rc entries=$n kb=$sz" >> "$out/results.txt"
 if [ $rc -eq 0 ]; then ls -A "$d" | head -20 | sed "s|^|$f  |" >> "$out/names.txt"; rm -rf "$d" "$d.log"; fi; }
export -f run1
xargs -P 4 -I{} bash -c 'run1 {} "$0" "$1" "$2"' "$repo" "$out" "$mode" < "$out/files.txt"
echo DONE >> "$out/results.txt"
