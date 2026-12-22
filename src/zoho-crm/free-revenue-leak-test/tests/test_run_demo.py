"""Offline source contracts for the Sandbox button, not a Deluge interpreter."""

import re
import unittest
from pathlib import Path


SOURCE = Path(__file__).resolve().parents[1] / "functions" / "run_demo.deluge"
BODY = re.sub(r"/\*.*?\*/|(?m:^\s*//[^\n]*)", "", SOURCE.read_text(encoding="utf-8"), flags=re.S)


def pattern(name):
    return re.compile(re.search(rf'{name}\.matches\("([^"]+)"\)', BODY).group(1))


class RunDemoButtonTests(unittest.TestCase):
    def test_inert_template_and_single_development_origin(self):
        self.assertEqual(re.findall(r"\{\{(\w+)\}\}", BODY), [
            "DEMO_DEVELOPMENT_ORIGIN", "DEMO_SELECT_CONNECTION_LINK_NAME",
        ])
        self.assertEqual(re.findall(r'\borigin\s*=\s*([^;]+);', BODY), ['"{{DEMO_DEVELOPMENT_ORIGIN}}"'])
        valid = pattern("origin")
        origin = "https://synthetic-1.development.catalystserverless.com"
        self.assertRegex(origin, valid)
        for other in ("{{DEMO_DEVELOPMENT_ORIGIN}}", origin.replace("https:", "http:"),
                      origin.replace(".development", ""), origin.replace("-", "."),
                      origin.replace("-", "@"), origin + ":443", origin + ".invalid",
                      origin + "/", origin + "?q", origin + "#fragment", origin + "\n"):
            with self.subTest(origin=other):
                self.assertIsNone(valid.fullmatch(other))

    def test_only_full_string_identifiers_reach_the_request(self):
        self.assertEqual(re.findall(r"input\.(\w+)", BODY), ["record_id", "user_id", "organization_id"])
        for variable, argument, minimum in (("lead_id", "record_id", 10), ("operator_id", "user_id", 1),
                                            ("org_id", "organization_id", 1)):
            self.assertIn(f'{variable} = ifnull(input.{argument},"");', BODY)
            self.assertIn(f"{variable}.equals({variable}.toString()) && {variable}.matches(", BODY)
            valid = pattern(variable)
            for width in (minimum, 30):
                self.assertIsNotNone(valid.fullmatch("9" * width))
            for bad in ("", "0", "0" + "1" * minimum, "1" * (minimum - 1), "1" * 31,
                        " " + "1" * minimum, "1" * minimum + "\n", "+" + "1" * minimum,
                        "1.1", "1e3", "９" * minimum):
                with self.subTest(variable=variable, value=bad):
                    self.assertIsNone(valid.fullmatch(bad))
        self.assertNotRegex(BODY, r"(?i)\.(?:trim|toLong|toDecimal|toNumber)\(")
        gate = "if(valid_origin && valid_lead && valid_user && valid_org)"
        self.assertLess(BODY.index(gate), BODY.index("invokeurl"))

    def test_one_fixed_private_json_post(self):
        self.assertEqual(re.findall(r'payload\.put\("(\w+)",([^)]+)\);', BODY), [
            ("crmModule", '"Leads"'), ("recordId", "lead_id"), ("userId", "operator_id"),
            ("organizationId", "org_id"),
        ])
        self.assertEqual(re.findall(r'request_headers\.put\(([^)]+)\);', BODY), [
            '"Content-Type","application/json"',
        ])
        self.assertEqual(BODY.lower().count("invokeurl"), 1)
        request = re.search(r"invokeurl\s*\[(.*?)\];", BODY, re.S).group(1)
        self.assertEqual([line.strip() for line in request.splitlines() if line.strip()], [
            'url : origin + "/server/demo_direct_select"', "type : POST", "body : payload.toString()",
            "headers : request_headers", 'connection : "{{DEMO_SELECT_CONNECTION_LINK_NAME}}"',
            "detailed : true", "response-format : STRING",
        ])
        self.assertNotRegex(BODY, r"(?i)\b(?:info|alert|sendmail|for\s+each|while|zoho|parameters|token)\b")

    def test_only_an_exact_success_can_open_the_fixed_landing(self):
        self.assertIn('response.get("responseHeader").get("content-type")', BODY)
        media = pattern("media_type")
        for value in ("text/plain", "text/plain; charset=utf-8"):
            self.assertIsNotNone(media.fullmatch(value))
        for value in ("", "text/html", "application/json", "text/plain; charset=utf-16", "text/plain, text/html"):
            self.assertIsNone(media.fullmatch(value))
        self.assertRegex(BODY, r'if\(response\.get\("responseCode"\)\.equals\(200\) && '
                         r'media_type\.matches\("[^"]+"\) && response\.get\("responseText"\)\.equals\("selected"\)\)'
                         r'\s*\{\s*result = "";\s*openUrl\(origin \+ "/app/index\.html","new window"\);\s*\}')
        self.assertEqual(BODY.lower().count("openurl("), 1)
        self.assertRegex(BODY, r'catch\(failure\)\s*\{\s*result = verify_message;\s*\}\s*return result;\s*$')
        self.assertEqual(re.findall(r'\bresult\s*=\s*([^;]+);', BODY), ["verify_message", '""', "verify_message"])
        self.assertRegex(BODY, r'verify_message = "[^"]*original Safari session[^"]+";')
