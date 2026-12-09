"""Optional sync log, turned on with `python main.py --log`.

One JSON object per line: room commands, what each device reports every two
seconds, and the timing events each device sends about its own starts (when
it pressed play, when the player really started, how far off it landed).
With it, a sync problem seen on real phones can be looked at afterwards.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any


class SyncLog:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self._file = path.open("a", buffering=1, encoding="utf-8")  # line-buffered

    def write(self, event: str, t_ms: float, **fields: Any) -> None:
        record = {"t": round(t_ms, 1), "wall": time.strftime("%H:%M:%S"), "ev": event}
        record.update({k: v for k, v in fields.items() if v is not None})
        try:
            line = json.dumps(record, allow_nan=False, separators=(",", ":"), default=str)
        except ValueError:
            return
        self._file.write(line + "\n")

    def close(self) -> None:
        self._file.close()
