"""Read the code and description columns in the published AZ and CO tariff tables."""

from collections import defaultdict
from html.parser import HTMLParser
import re
from .published_rows import add


class CodeTable(HTMLParser):
    def __init__(self, layout):
        super().__init__(convert_charrefs=True)
        self.pattern = re.compile(layout)
        self.rows = defaultdict(list)
        self.stack = []
        self.row = 0

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.row += 1
            self.stack.append((self.row, [], []))
        elif self.stack and tag in ("td", "th"):
            self.stack[-1][2].append([])

    def handle_data(self, data):
        if self.stack and self.stack[-1][2]:
            self.stack[-1][2][-1].append(data)

    def handle_endtag(self, tag):
        if not self.stack:
            return
        number, cells, current = self.stack[-1]
        if tag in ("td", "th") and current:
            cells.append(" ".join("".join(current.pop()).split()))
        elif tag == "tr":
            self.stack.pop()
            if len(cells) >= 2 and self.pattern.fullmatch(cells[0]):
                item = re.sub(r"[.\s]", "", cells[0])
                add(self.rows, item, cells[1], {"tableRow": number, "printedCode": cells[0]})


def html_rows(raw, profile):
    encoding, layout = {
        "az": ("cp1251", r"\d{4}\s+\d{2}\s+\d{3}\s+\d"),
        "co": ("iso-8859-1", r"\d{4}\.\d{2}\.\d{2}\.\d{2}"),
    }[profile]
    parser = CodeTable(layout)
    parser.feed(raw.decode(encoding, errors="replace"))
    parser.close()
    return parser.rows
