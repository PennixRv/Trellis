"""Private task-owner check for the Teamwork historical settlement writer."""

import json
import sys

from common.paths import get_repo_root
from common.task_continuity import ContinuityError, historical_teamwork_owner
from common.task_move import layout_lock


if __name__ == "__main__":
    try:
        root = get_repo_root()
        task_path, task_id, generation = sys.argv[1:]
        with layout_lock(root, inherited_fd=3):
            owner = historical_teamwork_owner(root, task_path, task_id, int(generation))
            print(json.dumps({"generation": owner}))
    except (ContinuityError, OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
