from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from urllib.parse import parse_qs, urlsplit
from .catalog import search
from .commerce import shopify_cart, shopify_webhook
from .cycle import run
from .store import ROOT, connect, import_facts, require


def api(db, path, query, mode="merchant"):
    if path == "/api/operations":
        return {"mode": mode, "report": run(db)}
    if path == "/api/operations/catalog":
        p = parse_qs(query, max_num_fields=5)
        scope = p.get("scope", ["destination"])[0]
        if scope == "sources":
            from .source_directory import source_directory

            return source_directory(db, p.get("country", [""])[0])
        require(scope in ("destination", "international"), "invalid search scope")
        if scope == "international":
            from .international import search_hs

            rows, total = search_hs(
                db,
                p.get("country", [""])[0],
                p.get("code", [""])[0],
                p.get("words", [""])[0],
                25,
                int(p.get("offset", ["0"])[0]),
            )
            return {"scope": "international_hs6", "total": total, "rows": rows}
        rows, total = search(
            db,
            p.get("country", [""])[0],
            p.get("code", [""])[0],
            p.get("words", [""])[0],
            25,
            int(p.get("offset", ["0"])[0]),
        )
        for r in rows:
            r["published"] = json.loads(r["published"])
        return {"total": total, "rows": rows}
    raise ValueError("unknown path")


def local_import(db, raw):
    require(len(raw) <= 1024 * 1024, "manifest too large")
    count = import_facts(db, json.loads(raw))
    return {"added": count, "cycle": run(db)["digest"]}


def serve(db_path, merchant, port, channels_only):
    require(1 <= port <= 65535, "invalid port")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, code, data, ct="application/json; charset=utf-8"):
            b = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode()
            self.send_response(code)
            for k, v in {
                "content-type": ct,
                "content-length": str(len(b)),
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                "referrer-policy": "no-referrer",
                "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
            }.items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(b)

        def handle_request(self):
            if not channels_only and (
                self.headers.get("Host") not in ("127.0.0.1:" + str(port), "localhost:" + str(port))
                or self.headers.get("Origin") not in (None, "http://" + self.headers.get("Host", ""))
            ):
                self.respond(403, {})
                return
            path = urlsplit(self.path)
            db = connect(db_path, merchant)
            try:
                if channels_only:
                    shop, secret = os.getenv("VEYGRIT_SHOPIFY_SHOP", ""), os.getenv("VEYGRIT_SHOPIFY_SECRET", "")
                    if self.command == "POST" and path.path == "/partners/receipts":
                        from .partners import signed_receipt

                        length = int(self.headers.get("Content-Length", "-1"))
                        require(0 < length <= 65536, "invalid receipt size")
                        self.connection.settimeout(10)
                        raw = self.rfile.read(length)
                        require(len(raw) == length, "truncated receipt")
                        self.respond(
                            200, {"status": signed_receipt(db, raw, self.headers.get("X-Veygrit-Signature", ""))}
                        )
                    elif self.command == "POST" and path.path == "/shopify/webhooks/orders":
                        length = int(self.headers.get("Content-Length", "-1"))
                        require(0 < length <= 2 * 1024 * 1024, "invalid body size")
                        self.connection.settimeout(10)
                        body = self.rfile.read(length)
                        require(len(body) == length, "truncated webhook")
                        self.respond(
                            200,
                            {
                                "status": shopify_webhook(
                                    db, body, {k.lower(): v for k, v in self.headers.items()}, shop, secret
                                )
                            },
                        )
                    elif self.command == "GET" and path.path == "/shopify/cart-estimate":
                        self.respond(200, shopify_cart(db, path.query, shop, secret))
                    else:
                        self.respond(404, {})
                elif self.command == "POST" and path.path == "/api/operations/import":
                    require(
                        self.headers.get("Origin") == "http://" + self.headers["Host"]
                        and self.headers.get("Content-Type", "").split(";")[0] == "application/json",
                        "local operator origin required",
                    )
                    length = int(self.headers.get("Content-Length", "-1"))
                    require(0 < length <= 1024 * 1024, "invalid manifest size")
                    self.connection.settimeout(10)
                    raw = self.rfile.read(length)
                    require(len(raw) == length, "truncated manifest")
                    self.respond(200, local_import(db, raw))
                elif self.command == "GET" and path.path in ("/", "/operations", "/operations.js"):
                    script = path.path.endswith(".js")
                    file = ROOT / "integrations" / "workbench" / ("operations.js" if script else "operations.html")
                    self.respond(
                        200,
                        file.read_bytes(),
                        "text/javascript; charset=utf-8" if script else "text/html; charset=utf-8",
                    )
                elif self.command == "GET" and path.path in ("/api/operations", "/api/operations/catalog"):
                    self.respond(200, api(db, path.path, path.query))
                else:
                    self.respond(404, {})
            except (ValueError, KeyError, TypeError, OverflowError, IndexError):
                self.respond(400, {"error": "invalid_or_unverified_request"})
            finally:
                db.close()

        do_GET = handle_request
        do_POST = handle_request

    print("Veygrit operations listening on http://127.0.0.1:" + str(port), flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
