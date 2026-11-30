"""Check deployed Cast using Chromium 75's own HTML parser, V8 and networking."""
import argparse
from html.parser import HTMLParser
import subprocess
from tempfile import TemporaryDirectory

TABLET = ("Mozilla/5.0 (Linux; Android 8.0.0; Tablet; wv) "
          "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/75.0.3770.101 Safari/537.36")


class Document(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ready = False
        self.elements = set()
        self.visible_ids = set()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "html":
            self.ready = attrs.get("data-app-ready") == "true"
        if "id" in attrs:
            self.elements.add(attrs["id"])
            if "hidden" not in attrs:
                self.visible_ids.add(attrs["id"])


def check(binary, url):
    version = subprocess.check_output([binary, "--version"], text=True).strip()
    assert "75." in version, "This smoke test needs Chromium 75"
    with TemporaryDirectory(prefix="cast-compat-") as profile:
        for role in ("", "send", "receive"):
            result = subprocess.run([
                binary, "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
                "--no-first-run", "--user-data-dir=" + profile, "--user-agent=" + TABLET,
                "--virtual-time-budget=6000", "--dump-dom", url.rstrip("/") + "/#" + role,
            ], capture_output=True, timeout=40, check=True)
            html = result.stdout.decode()
            doc = Document()
            doc.feed(html)
            assert doc.ready, f"{version} could not start the application on {role or 'home'}"
            if role == "send":
                assert {"room-name", "start", "active-view"} <= doc.visible_ids
            elif role == "receive":
                assert {"rooms", "refresh", "active-view"} <= doc.visible_ids
                assert ('class="list-item"' in html or "暂无在线通道" in html), "Channel list did not finish loading"
            else:
                assert "home-view" in doc.visible_ids and "active-view" not in doc.visible_ids
            print(f"{version} loaded {role or 'home'}.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary")
    parser.add_argument("url")
    args = parser.parse_args()
    check(args.binary, args.url)
