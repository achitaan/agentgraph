from .core import notify


def run_job(job, user):
    """Run `job()`; if it raises, tell the user and return False."""
    try:
        job()
    except Exception as exc:
        notify("Job %s failed: %s" % (job.__name__, exc), user, "error")
        return False
    return True
