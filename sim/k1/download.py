"""Report network bytes during Docker preparation, then verify the pinned digest."""

from hashlib import sha256
from io import BytesIO
from time import monotonic
from urllib.request import urlopen


def download(url, digest):
    with urlopen(url, timeout=90) as response:
        total = response.length or 0
        data = BytesIO()
        next_report = 0

        def report():
            print(f"PACMAHS_DOWNLOAD {data.tell()} {total}", flush=True)

        report()
        while chunk := response.read(64 * 1024):
            data.write(chunk)
            now = monotonic()
            if now >= next_report:
                report()
                next_report = now + 0.25
        report()
        payload = data.getvalue()
    if sha256(payload).hexdigest() != digest:
        raise ValueError(f"{url}: unexpected SHA-256")
    return payload
