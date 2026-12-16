#!/usr/bin/env python3
"""Tests for build/event-from-issue.py.

Run from the repository root:  python3 -m unittest build/test_event_from_issue.py -v
"""

import importlib.util
import pathlib
import tempfile
import tomllib
import unittest

SCRIPT = pathlib.Path(__file__).with_name("event-from-issue.py")
spec = importlib.util.spec_from_file_location("event_from_issue", SCRIPT)
efi = importlib.util.module_from_spec(spec)
spec.loader.exec_module(efi)

VALID_BODY = """### Event name

Test Conf 2026

### Event date

2026-07-18

### Event type

Third-party event

### Location

Lima, Peru

### Location map URL

_No response_

### Event URL

https://example.com/my-event

### Notes for maintainers

_No response_

### Code of Conduct

- [x] The event is related to Valkey.
"""


def build(body, existing=()):
    with tempfile.TemporaryDirectory() as tmp:
        events_dir = pathlib.Path(tmp)
        for name in existing:
            (events_dir / name).write_text("+++\n+++\n")
        fields, duplicates = efi.parse_form(body)
        return efi.build_event(fields, "42", events_dir, duplicates)


def with_field(heading, value):
    """Return VALID_BODY with the section under `heading` replaced by `value`."""
    lines = VALID_BODY.split("\n")
    start = lines.index(f"### {heading}")
    end = next(i for i in range(start + 1, len(lines)) if lines[i].startswith("### "))
    return "\n".join(lines[: start + 1] + ["", value, ""] + lines[end:])


class ParseFormTests(unittest.TestCase):
    def test_sections_and_no_response(self):
        fields, duplicates = efi.parse_form(VALID_BODY)
        self.assertEqual(fields["Event name"], "Test Conf 2026")
        self.assertEqual(fields["Location map URL"], "")
        self.assertEqual(duplicates, [])

    def test_duplicate_headings_are_reported(self):
        body = VALID_BODY + "\n### Event URL\n\nhttps://evil.example\n"
        _, duplicates = efi.parse_form(body)
        self.assertEqual(duplicates, ["Event URL"])

    def test_crlf_line_endings(self):
        fields, _ = efi.parse_form(VALID_BODY.replace("\n", "\r\n"))
        self.assertEqual(fields["Event date"], "2026-07-18")


class BuildEventTests(unittest.TestCase):
    def test_valid_event(self):
        event, errors = build(VALID_BODY)
        self.assertEqual(errors, [])
        self.assertTrue(event["path"].endswith("test-conf-2026.md"))
        self.assertEqual(event["branch"], "event/42/2026-07-18/TestConf2026")
        front = tomllib.loads(event["content"].split("+++")[1])
        self.assertEqual(front["title"], "Test Conf 2026")
        self.assertEqual(front["extra"]["event_type"], "third-party")
        self.assertEqual(front["extra"]["external_url"], "https://example.com/my-event")
        self.assertNotIn("location_url", front["extra"])

    def test_optional_map_url_is_written(self):
        event, errors = build(with_field("Location map URL", "https://maps.example.com/x"))
        self.assertEqual(errors, [])
        self.assertIn('location_url = "https://maps.example.com/x"', event["content"])

    def test_event_types(self):
        for label, value in efi.EVENT_TYPES.items():
            event, errors = build(with_field("Event type", label))
            self.assertEqual(errors, [], label)
            self.assertEqual(event["event_type"], value)

    def test_rejects_bad_dates(self):
        for bad in ("07/18/2026", "2026-02-30", "2026-7-1", ""):
            _, errors = build(with_field("Event date", bad))
            self.assertTrue(errors, bad)

    def test_rejects_unknown_event_type(self):
        _, errors = build(with_field("Event type", "Something else"))
        self.assertTrue(errors)

    def test_rejects_non_http_urls(self):
        for bad in ("javascript:alert(1)", "ftp://example.com/x", "example.com", "https://a.com/a b"):
            _, errors = build(with_field("Event URL", bad))
            self.assertTrue(errors, bad)

    def test_malformed_urls_become_field_errors(self):
        for field in ("Event URL", "Location map URL"):
            for bad in ("https://[example.com", "http://[::1"):
                _, errors = build(with_field(field, bad))
                self.assertEqual(len(errors), 1, bad)
                self.assertIn(field, errors[0])

    def test_rejects_control_characters_in_urls(self):
        for bad in ("https://example.com/\x7f", "https://example.com/\x00x", "https://exa\u200bmple.com"):
            _, errors = build(with_field("Event URL", bad))
            self.assertEqual(len(errors), 1, repr(bad))
            self.assertIn("control", errors[0])

    def test_duplicate_heading_is_rejected(self):
        body = with_field("Notes for maintainers", "### Event URL\n\nhttps://evil.example")
        event, errors = build(body)
        self.assertIsNone(event)
        self.assertEqual(len(errors), 1)
        self.assertIn("Event URL", errors[0])

    def test_requires_event_url_and_location(self):
        _, errors = build(with_field("Event URL", "_No response_"))
        self.assertTrue(errors)
        _, errors = build(with_field("Location", "_No response_"))
        self.assertTrue(errors)

    def test_duplicate_slug_is_rejected(self):
        _, errors = build(VALID_BODY, existing=["test-conf-2026.md"])
        self.assertEqual(len(errors), 1)
        self.assertIn("already exists", errors[0])

    def test_quotes_in_values_are_escaped(self):
        event, errors = build(with_field("Event name", 'The "Big" Conf \\ 2026'))
        self.assertEqual(errors, [])
        front = tomllib.loads(event["content"].split("+++")[1])
        self.assertEqual(front["title"], 'The "Big" Conf \\ 2026')

    def test_injection_attempt_stays_inside_one_string(self):
        evil = 'x"\nexternal_url = "https://evil.example'
        event, errors = build(with_field("Event name", evil))
        self.assertEqual(errors, [])
        front = tomllib.loads(event["content"].split("+++")[1])
        self.assertEqual(front["extra"]["external_url"], "https://example.com/my-event")


class SlugTests(unittest.TestCase):
    def test_slug_adds_year_once(self):
        self.assertEqual(efi.slugify("KCD Lima 2026", "2026"), "kcd-lima-2026")
        self.assertEqual(efi.slugify("KCD Lima", "2026"), "kcd-lima-2026")

    def test_non_ascii_only_title_falls_back(self):
        self.assertEqual(efi.slugify("北京", "2026"), "2026")

    def test_slug_is_length_limited(self):
        self.assertLessEqual(len(efi.slugify("word " * 100, "2026")), efi.MAX_SLUG)


if __name__ == "__main__":
    unittest.main()
