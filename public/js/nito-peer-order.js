(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports)
    module.exports = api;
  else
    root.NitoPeerOrder = api;
})(globalThis, function() {
  'use strict';

  const natural = new Intl.Collator('en', {numeric: true, sensitivity: 'base'});

  function versionKey(value) {
    // Core subversions can include a slash wrapper and a parenthesized comment.
    const agent = String(value || '').trim().replace(/^\/+/, '').split(/[/(]/, 1)[0];
    const [name, version = ''] = agent.split(':', 2);
    const client = name.trim().toLowerCase();
    const [release, ...suffix] = version.trim().split('+', 1)[0].split('-');
    const group = client === 'nito' ? 0 : client ? 1 : 2;
    return {group, client, release, prerelease: suffix.join('-')};
  }

  function compareVersions(a, b, direction) {
    const clientOrder = a.group - b.group || natural.compare(a.client, b.client);
    if (clientOrder) return clientOrder;

    const releaseOrder = natural.compare(a.release, b.release);
    if (releaseOrder) return direction * releaseOrder;
    if (a.prerelease && !b.prerelease) return -direction;
    if (b.prerelease && !a.prerelease) return direction;
    return direction < 0 ? natural.compare(b.prerelease, a.prerelease) : natural.compare(a.prerelease, b.prerelease);
  }

  function ipv6Digits(part) {
    return part.split(':').filter(Boolean).map(word => word.padStart(4, '0')).join('');
  }

  function addressKey(value) {
    const address = String(value || '').toLowerCase();
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address))
      return '4:' + address.split('.').map(octet => octet.padStart(3, '0')).join('.');

    if (address.includes(':')) {
      try {
        // The URL parser also normalizes IPv6 addresses with an embedded IPv4 tail.
        const ipv6 = new URL('http://[' + address + ']').hostname.slice(1, -1);
        const [left, right = ''] = ipv6.split('::');
        const tail = ipv6Digits(right);
        return '6:' + ipv6Digits(left).padEnd(32 - tail.length, '0') + tail;
      } catch {
        // Unrecognized endpoints use the hostname ordering below.
      }
    }
    return 'host:' + address;
  }

  return {versionKey, compareVersions, addressKey};
});
