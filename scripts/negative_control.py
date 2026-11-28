"""Negative-control mutation tripwire for devpost-hybrid-ai-31808."""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]


def _run_mutated(rel_path: str, old_token: str, new_token: str) -> int:
    with tempfile.TemporaryDirectory(prefix="hybrid_negctl_") as tmp:
        work = Path(tmp)
        for item in ("package.json", "src", "tests"):
            src = PROJECT_ROOT / item
            dst = work / item
            if src.is_dir():
                shutil.copytree(src, dst)
            else:
                shutil.copy2(src, dst)

        target = work / rel_path
        content = target.read_text(encoding="utf-8")
        if old_token not in content:
            print(f"MUTATION_SETUP_ERROR: {old_token!r} not found in {rel_path}", file=sys.stderr)
            return 0
        target.write_text(content.replace(old_token, new_token, 1), encoding="utf-8")

        proc = subprocess.run(
            ["node", "--test", "tests/hybrid_ai.test.mjs"],
            cwd=str(work),
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            print(f"EXPECTED_REJECTION: test suite caught mutation in {rel_path}", file=sys.stderr)
            return 1
        return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--corrupt-pii-redaction", action="store_true")
    group.add_argument("--corrupt-hybrid-mode", action="store_true")
    args = parser.parse_args(argv)

    if args.corrupt_pii_redaction:
        return _run_mutated(
            "src/features/field_triage/index.mjs",
            'clean = replaceCount(clean, SSN_RE, "[REDACTED_SSN]");',
            "// pii redaction disabled",
        )
    if args.corrupt_hybrid_mode:
        return _run_mutated(
            "src/features/hybrid_router/index.mjs",
            "mode: InferenceMode.PREFER_ON_DEVICE,",
            "mode: InferenceMode.PREFER_IN_CLOUD,",
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
