"""Hold the native Task layout lock for a Teamwork cleanup invocation."""

from pathlib import Path
import sys

from common.task_move import layout_lock, require_settled_layout


if __name__ == "__main__":
    try:
        root = Path(sys.argv[1]).resolve(strict=True)
        with layout_lock(root):
            require_settled_layout(root)
            print("locked", flush=True)
            # The parent's exit closes stdin and releases the OS lock.
            if sys.stdin.buffer.read(1) != b"":
                raise ValueError("Unexpected cleanup-window input")
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
