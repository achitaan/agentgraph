import threading
from collections import namedtuple

Result = namedtuple("Result", "ok value error")


def run_all(funcs, workers=4):
    """Run every callable in `funcs` and collect what they return."""
    results = []
    threads = []

    def run(func):
        results.append(Result(True, func(), None))

    for func in funcs:
        thread = threading.Thread(target=run, args=(func,))
        thread.start()
        threads.append(thread)
    for thread in threads:
        thread.join()
    return results
