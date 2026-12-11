import os

from . import fakehome

fakehome.install()
# A run from a chat's shell carries the chat's session id; with it `agentgraph record` in a test would write a task-close marker
# for that chat into the real rollover folder. Tests that need it set it themselves, with a rollover home of their own.
os.environ.pop("OPENCODE_SESSION_ID", None)
