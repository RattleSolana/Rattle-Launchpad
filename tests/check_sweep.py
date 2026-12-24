#!/usr/bin/env python3
"""Delete each program check in turn and see whether a test notices.

A check is an `if ... {` line followed by `return ERROR;`, `return e;` (a
helper's error passed on) or `return false;`. The condition is replaced with
`false` in a temporary copy and the VM tests run against it. Where it joins
several with `||`, each is also left out by itself: FILE:LINE/1 and so on.
The repository itself is never changed. Fetch the fixtures first.

  python3 tests/check_sweep.py --out sweep.tsv --jobs 4
  python3 tests/check_sweep.py --out one.tsv --only launchpad.rt:257

CAUGHT   a behaviour test failed without the check
MISSED   only the frozen-release hash test failed
SKIP     no condition right above the return: test it by hand
INVALID  the run did not finish: build error, full disk or timeout

MISSED does not mean exploitable. Solana, a called program or a later check
may refuse the same input. Read each one before writing its test.
"""

import argparse
import os
import pathlib
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading

ROOT = pathlib.Path(__file__).resolve().parent.parent
FILES = ["launchpad.rt", "pool.rt", "cpi.rt"]
SUITES = ["v3_vm", "v3_mainnet"]
# Compares release bytes, so it fails on any source change.
HASH_TEST = "devnet_vm_uses_the_frozen_release"
RETURN = re.compile(r"^\s*return (?:[A-Z_]+|e|false);\s*$")
CONDITION = re.compile(r"^(\s*(?:\} else )?)if (.*) \{\s*$", re.S)


def find_checks():
    for name in FILES:
        lines = (ROOT / "programs/v3" / name).read_text().splitlines()
        for i, line in enumerate(lines):
            if not RETURN.match(line):
                continue
            start = condition_start(lines, i)
            if start is None:
                yield name, str(i + 1), line.strip(), None, None
                continue
            # One line for the condition, then blanks, so that the line
            # numbers kept in the program stay the same.
            found = CONDITION.match("\n".join(lines[start:i]))
            blanks = "\n" * (i - start)
            yield name, str(i + 1), line.strip(), start, f"{found[1]}if false {{{blanks}"
            parts = alternatives(" ".join(found[2].split()))
            for j, part in enumerate(parts if len(parts) > 1 else []):
                rest = " || ".join(parts[:j] + parts[j + 1:])
                yield name, f"{i + 1}/{j + 1}", f"{line.strip()} without {part}", start, f"{found[1]}if {rest} {{{blanks}"


def alternatives(condition):
    """The conditions joined by `||` outside any brackets."""
    parts, depth, start = [], 0, 0
    for i, c in enumerate(condition):
        depth += (c in "([") - (c in ")]")
        if depth == 0 and condition.startswith("||", i):
            parts.append(condition[start:i].strip())
            start = i + 2
    return parts + [condition[start:].strip()]


def condition_start(lines, i):
    """The first line of the condition guarding the return on line i, if any.
    One that spans several lines continues each with an operator or a brace."""
    start = i - 1
    while re.match(r"^\s*(\|\||&&|\{\s*$)", lines[start]):
        start -= 1
    return start if CONDITION.match("\n".join(lines[start:i])) else None


def run_tests(repo, target, timeout):
    """The names of failed tests, or None if a suite did not finish."""
    cmd = ["cargo", "test", "--release", "--locked", "--no-fail-fast"]
    for suite in SUITES:
        cmd += ["--test", suite]
    env = dict(os.environ, CARGO_TARGET_DIR=str(target))
    try:
        out = subprocess.run(
            cmd, cwd=repo / "tests", env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            errors="replace", timeout=timeout,
        ).stdout
    except subprocess.TimeoutExpired:
        return None
    if len(re.findall(r"^test result:", out, re.M)) != len(SUITES):
        return None
    return re.findall(r"^test (\S+) .*FAILED$", out, re.M)


def main():
    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--out", required=True, help="results file, tab separated")
    p.add_argument("--jobs", type=int, default=1, help="copies to run in parallel")
    p.add_argument("--only", action="append", metavar="FILE:LINE",
                   help="the line of the return, with /N for one condition; repeatable")
    p.add_argument("--timeout", type=int, default=1200, help="seconds per run")
    args = p.parse_args()

    checks = list(find_checks())
    if args.only:
        wanted = set(args.only)
        checks = [c for c in checks if f"{c[0]}:{c[1]}" in wanted]
        missing = wanted - {f"{c[0]}:{c[1]}" for c in checks}
        if missing:
            p.error("no check at " + ", ".join(sorted(missing)))
    todo = queue.Queue()
    for check in checks:
        todo.put(check)
    results, errors, lock = {}, [], threading.Lock()

    def worker(tmp):
        try:
            repo, target = tmp / "repo", tmp / "target"
            shutil.copytree(ROOT, repo, ignore=shutil.ignore_patterns("target", "node_modules"))
            baseline = run_tests(repo, target, args.timeout)
            if baseline != []:
                raise RuntimeError(f"the unchanged programs do not pass: {baseline}")
            while not errors:
                try:
                    name, line, code, start, changed = todo.get_nowait()
                except queue.Empty:
                    return
                failed = []
                if start is None:
                    status = "SKIP"
                else:
                    path = repo / "programs/v3" / name
                    original = path.read_text()
                    lines = original.splitlines(keepends=True)
                    lines[start:int(line.split("/")[0]) - 1] = [changed]
                    path.write_text("".join(lines))
                    try:
                        found = run_tests(repo, target, args.timeout)
                    finally:
                        path.write_text(original)
                    # Without the hash failure the change never took effect.
                    if found is None or HASH_TEST not in found:
                        status = "INVALID"
                    else:
                        failed = [t for t in found if t != HASH_TEST]
                        status = "CAUGHT" if failed else "MISSED"
                with lock:
                    results[name, line] = (status, code, " ".join(failed))
                    print(f"{len(results)}/{len(checks)} {name}:{line} {status}", flush=True)
        except Exception as e:  # stop every worker, then report
            errors.append(e)

    with tempfile.TemporaryDirectory(prefix="check-sweep-") as tmp:
        threads = []
        for j in range(max(1, min(args.jobs, len(checks)))):
            d = pathlib.Path(tmp) / str(j)
            d.mkdir()
            threads.append(threading.Thread(target=worker, args=(d,)))
        for t in threads:
            t.start()
        for t in threads:
            t.join()

    with open(args.out, "w") as f:
        for (name, line), row in sorted(results.items(), key=lambda r: (r[0][0], [int(n) for n in r[0][1].split("/")])):
            f.write("\t".join([name, line, *row]) + "\n")
    counts = {}
    for status, _, _ in results.values():
        counts[status] = counts.get(status, 0) + 1
    print(", ".join(f"{k} {v}" for k, v in sorted(counts.items())))
    if errors:
        sys.exit(f"stopped: {errors[0]}")
    if "INVALID" in counts:
        sys.exit(1)


if __name__ == "__main__":
    main()
