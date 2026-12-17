"""Record the paired PAPER simulation's inputs from the local market cache."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request

directory = Path(sys.argv[1])
lock = (directory / "recorder.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
config = json.loads((directory / "header.json").read_text())
symbols = [rule["symbol"] for rule in config["rules"]]
if "BTCUSDT" not in symbols:
    symbols.append("BTCUSDT")  # Benchmark only. The trading universe stays pinned.


def proxy_address():
    return subprocess.check_output([
        "docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        "nexus-quant-contract-trader-binance-proxy",
    ], timeout=5).decode().strip()


def cached(ip, feed, batch):
    url = "http://{}:3100/market/{}?symbols={}".format(ip, feed, ",".join(batch))
    with urllib.request.urlopen(url, timeout=2) as response:
        return json.load(response)["rows"]


def write(stream, row):
    stream.write(json.dumps(row, separators=(",", ":")) + "\n")
    stream.flush()


def record():
    ip = proxy_address()
    start = int(time.time() * 1000)
    name = "ticks-{}-{}.jsonl".format(start, os.getpid())
    with (directory / name).open("x") as stream:
        write(stream, dict(config, header=True, start=start))
        last_minutes = None
        index = 0
        while time.time() * 1000 - start < 3600000:
            data = {}
            if index % 5 == 0:
                candles = cached(ip, "strategy-klines", symbols)
                data["ks"] = {r["symbol"]: r["candles"] for r in candles if r["ready"]}
            rows = [row for offset in range(0, len(symbols), 6)
                    for row in cached(ip, "mark-prices", symbols[offset:offset + 6])]
            # Independent PAPER execution study. A cold book must not stop either wallet.
            try:
                books = cached(ip, "book-tickers", symbols)
                data["quotes"] = [[r["symbol"], r["updateId"], r["eventTime"], r["bidPrice"],
                                   r["bidQuantity"], r["askPrice"], r["askQuantity"]]
                                  for r in books if r["fresh"]]
            except urllib.error.HTTPError as error:
                if error.code == 503:
                    payload = json.load(error)
                    data["quotes"] = [[r["symbol"], r["updateId"], r["eventTime"], r["bidPrice"],
                                       r["bidQuantity"], r["askPrice"], r["askQuantity"]]
                                      for r in payload.get("rows", []) if payload.get("connected") and r["fresh"]]
            except (OSError, ValueError, KeyError):
                pass
            try:
                minutes = json.loads((directory / "minute-cache.json").read_text())
                if minutes != last_minutes:
                    data["minutes"] = minutes
                    last_minutes = minutes
            except (OSError, ValueError):
                pass
            if rows:
                data["rows"] = [[r["symbol"], r["markPrice"], r["time"], r["receivedAt"]] for r in rows]
                write(stream, dict(data, at=int(time.time() * 1000)))
                index += 1
            time.sleep(2)


while True:
    try:
        record()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(type(error).__name__, file=sys.stderr, flush=True)
        time.sleep(10)

