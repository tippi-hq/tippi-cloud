/**
 * The part of a network address that belongs to one customer: all of an IPv4 address, or the first
 * half of an IPv6 one, whose other half anyone can change at will.
 */
export function addressBlock(address: string): string {
  if (!address.includes(':')) return address;
  const [start = '', end] = address.split('::');
  const groups = start === '' ? [] : start.split(':');
  if (end !== undefined) {
    const after = end === '' ? 0 : end.split(':').length;
    while (groups.length + after < 8) groups.push('0');
  }
  return groups.slice(0, 4).join(':');
}
