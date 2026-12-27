from __future__ import annotations

import argparse
from pathlib import Path
from typing import Sequence

from city_pack_builder.builder import build_city_pack_file


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="city_pack_builder",
        description=(
            "Compile synthetic or city elevation, street-graph, and place "
            "fixtures into a versioned SWPK binary City Pack."
        ),
    )
    parser.add_argument(
        "-i",
        "--input",
        required=True,
        type=Path,
        help="Path to input JSON fixture file.",
    )
    parser.add_argument(
        "-o",
        "--output",
        required=True,
        type=Path,
        help="Path to output .swpk binary City Pack file.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    payload = build_city_pack_file(args.input, args.output)
    print(f"Wrote {len(payload)} bytes to {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
