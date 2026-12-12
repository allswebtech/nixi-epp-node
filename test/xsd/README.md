# EPP XML schemas (test only)

These schema files validate the XML the library sends. They are not shipped in the npm package.

| File | Source |
|---|---|
| `epp-1.0.xsd`, `eppcom-1.0.xsd` | RFC 5730 |
| `domain-1.0.xsd` | RFC 5731 |
| `host-1.0.xsd` | RFC 5732 |
| `contact-1.0.xsd` | RFC 5733 |
| `rgp-1.0.xsd` | RFC 3915 |
| `secDNS-1.1.xsd` | RFC 5910 |
| `idn-1.0.xsd` | draft-ietf-eppext-idnmap-02, section 3.3 "Formal Syntax" (the IDN extension the registry offers, `urn:ietf:params:xml:ns:idn-1.0`) |
| `fee-0.7.xsd` | draft-brown-epp-fees-04, section "Formal Syntax" (the draft that defines `urn:ietf:params:xml:ns:fee-0.7`) |
| `all.xsd` | test-only wrapper that imports the others |

The RFC schemas are unmodified copies from the
[IANA XML registry](https://www.iana.org/assignments/xml-registry/xml-registry.xhtml#schema).
The fee and IDN schemas were extracted from the Internet-Draft texts, with the draft's page headers and
blank lines removed.

Copyright (c) IETF Trust and the persons identified as authors of the code. All rights reserved.
They are redistributed under the Simplified BSD License as described in Section 4.e of the IETF
Trust's Legal Provisions Relating to IETF Documents (<https://trustee.ietf.org/license-info>).
