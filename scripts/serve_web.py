"""Static file server for the web viewer.

Sends `Cache-Control: no-cache` so the browser revalidates every file. The
viewer is plain ES modules with no build step, and module imports carry no
version query, so without this an edited module can be served stale.
"""

import argparse
import functools
import http.server
import pathlib


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4173)
    parser.add_argument("--bind", default="127.0.0.1")
    arguments = parser.parse_args()
    root = pathlib.Path(__file__).resolve().parent.parent
    handler = functools.partial(Handler, directory=str(root))
    with http.server.ThreadingHTTPServer((arguments.bind, arguments.port), handler) as server:
        print(f"Fluid Lab is available at http://{arguments.bind}:{arguments.port}/viewer-web/")
        server.serve_forever()


if __name__ == "__main__":
    main()
