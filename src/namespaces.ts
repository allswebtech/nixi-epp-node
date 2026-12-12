/** XML namespaces of EPP and the extensions this library speaks. */
export const NS = {
  epp: 'urn:ietf:params:xml:ns:epp-1.0',
  domain: 'urn:ietf:params:xml:ns:domain-1.0',
  contact: 'urn:ietf:params:xml:ns:contact-1.0',
  host: 'urn:ietf:params:xml:ns:host-1.0',
  secDNS: 'urn:ietf:params:xml:ns:secDNS-1.1',
  rgp: 'urn:ietf:params:xml:ns:rgp-1.0',
  fee: 'urn:ietf:params:xml:ns:fee-0.7',
  idn: 'urn:ietf:params:xml:ns:idn-1.0',
  loginSec: 'urn:ietf:params:xml:ns:epp:loginSec-1.0',
} as const;

/** Object services the login asks for (only those the greeting offers). */
export const OBJECT_URIS: readonly string[] = [NS.domain, NS.contact, NS.host];

/** Extensions the library can use; the login declares those the greeting offers. */
export const EXTENSION_URIS: readonly string[] = [NS.secDNS, NS.rgp, NS.fee, NS.idn];

/** Registry endpoints (measured 12 Dec 2026). */
export const HOSTS = {
  production: 'epp.nixiregistry.in',
  ote: 'epp.ote.nixiregistry.in',
} as const;

/** IANA port for EPP over TLS (RFC 5734). */
export const DEFAULT_PORT = 700;
