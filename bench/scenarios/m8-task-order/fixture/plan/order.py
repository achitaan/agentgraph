def order(tasks):
    """Return the task names so that every task comes after the tasks it depends on."""
    seen, out = set(), []

    def visit(name):
        if name in seen:
            return
        seen.add(name)
        for dep in tasks[name]:
            visit(dep)
        out.append(name)

    for name in tasks:
        visit(name)
    return out
