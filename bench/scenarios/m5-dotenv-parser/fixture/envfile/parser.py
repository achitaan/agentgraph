def parse(text):
    """Read `.env` text into a dict. See SPEC.md."""
    env = {}
    for line in text.splitlines():
        if "=" in line:
            key, _, value = line.partition("=")
            env[key.strip()] = value.strip()
    return env
