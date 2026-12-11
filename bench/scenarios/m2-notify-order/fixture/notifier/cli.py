import argparse

from .core import notify


def main(argv):
    parser = argparse.ArgumentParser(prog="notify")
    parser.add_argument("user")
    parser.add_argument("message")
    parser.add_argument("--level", default="info")
    args = parser.parse_args(argv)
    return notify(args.message, args.user, args.level)
