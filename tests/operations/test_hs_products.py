from unittest import TestCase

from operations.hs_products import english, japanese, structure, uk_numbers, uk_prefixes


class ProductIndexTests(TestCase):
    def test_incomplete_index_and_wrong_edition_fail(self):
        for version in ["HS2017", "HS2022"]:
            with self.assertRaises(ValueError):
                structure({"className": version, "classCode":"H6", "more":False, "results":[]})

    def test_hierarchy_includes_parent_but_not_national_children(self):
        def row(number, level, title):
            return (f'<tr><td class="shell_var1_CSTNO tdf" style="">{number}</td>'
                    '<td class="shell_var1_HSCODE" style=""></td>'
                    f'<td class="shell_var1_ITEM_NAME" style="padding-left:{level}em;">{title}</td></tr>')
        raw = row("61.09", 0, "Tシャツ") + row("6109.10", 1, "綿製") + row("", 2, "国内細分")
        paths = japanese(raw.encode("cp932"), "61")
        self.assertEqual(paths, {"610910": ["Tシャツ", "綿製"]})
        us = [{"htsno":"6109", "indent":"0", "description":"T-shirts"},
              {"htsno":"6109.10", "indent":"1", "description":"Of cotton"},
              {"htsno":"6109.10.01", "indent":"2", "description":"National line"}]
        self.assertEqual(english(us, paths), {"610910":["T-shirts", "Of cotton"]})
        with self.assertRaises(ValueError):
            english(us + [dict(us[1], description="Conflicting path")], paths)
        with self.assertRaises(ValueError):
            japanese((raw + raw).encode("cp932"), "61")

    def test_uk_dates_and_suffix_are_mandatory(self):
        row = dict(item_id="6109100000", suffix="80", validity_start="2026-01-01", validity_end="#NA")
        self.assertEqual(uk_prefixes([row]), {"610910"})
        self.assertEqual(uk_prefixes([dict(row, validity_end="2026-12-20"), dict(row, suffix="10"),
                                     dict(row, validity_start="2026-12-22")]), set())

    def test_publication_suffixes_keep_zeros_and_do_not_cross_headings(self):
        from operations.hs_products import us_numbers

        def row(code, suffix, label):
            return (f'<tr><td class="shell_var1_CSTNO tdf" style="">{code}</td>'
                    f'<td class="shell_var1_HSCODE" style="">{suffix}</td>'
                    f'<td class="shell_var1_ITEM_NAME" style="">{label}</td></tr>')

        data = row("61.09", "", "A") + row("6109.10", "", "B") + row("", "010", "C") + row("", "010", "D")
        numbers = set()
        japanese(data.encode(), "61", numbers)
        self.assertEqual(numbers, {"610910010"})
        for invalid in [row("61.10", "123", "E"), row("", "10", "E")]:
            with self.assertRaises(ValueError):
                japanese((data + invalid).encode(), "61", set())
        self.assertEqual(us_numbers([{"htsno": "9102.11.10"}, {"htsno": "8517.13.00.00"}]),
                         {"91021110", "85171300", "8517130000"})

    def test_uk_suppressed_history_cannot_reappear_from_an_open_ended_record(self):
        old = dict(sid="93999", item_id="0302410010", suffix="80", validity_start="2012-01-01", validity_end="#NA")
        live = dict(old, sid="112", item_id="0302410000")
        history = [old, dict(old, validity_end="2023-12-31"), live]
        report = dict(commodity__sid="112", commodity__code="0302410000", commodity__suffix="80",
                      commodity__validity_start="2024-01-01", commodity__validity_end="#NA")
        self.assertEqual(uk_numbers(history, [report, dict(report, commodity__code="0302410010",
                         commodity__sid="93999", commodity__validity_end="2023-12-31")]), {"0302410000"})
        for invalid in ([], [dict(report, commodity__sid="999")], [dict(report, commodity__suffix="10")],
                        [dict(report, commodity__validity_start="2027-01-01")]):
            with self.assertRaises(ValueError):
                uk_numbers(history, invalid)
