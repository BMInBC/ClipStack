function detectIpFamily(ip: string): 0 | 4 | 6 {
  if (parseIpv4Octets(ip) !== null) return 4;
  if (expandIpv6Groups(ip) !== null) return 6;
  return 0;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateOrReservedIpv4Octets(
  octets: [number, number, number, number],
): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 (this host)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

function expandIpv6Groups(rawIp: string): number[] | null {
  const zoneIdx = rawIp.indexOf("%");
  const cleaned = (zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp)
    .trim()
    .toLowerCase();
  if (!cleaned) return null;

  // Handle dotted IPv4 tail if present (e.g. ::ffff:127.0.0.1)
  let ipv6Part = cleaned;
  let embeddedV4Groups: number[] | null = null;
  const lastColon = cleaned.lastIndexOf(":");
  if (lastColon >= 0 && cleaned.slice(lastColon + 1).includes(".")) {
    const v4Str = cleaned.slice(lastColon + 1);
    const octets = parseIpv4Octets(v4Str);
    if (!octets) return null;
    embeddedV4Groups = [
      (octets[0] << 8) | octets[1],
      (octets[2] << 8) | octets[3],
    ];
    ipv6Part =
      lastColon === 0
        ? ""
        : cleaned.slice(0, cleaned[lastColon - 1] === ":" ? lastColon + 1 : lastColon);
    if (cleaned.startsWith("::") && lastColon === 1) {
      ipv6Part = "::";
    }
  }

  const targetGroups = embeddedV4Groups ? 6 : 8;
  const doubleColonParts = ipv6Part.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const result: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      result.push(Number.parseInt(token, 16));
    }
    return result;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!);
    const right = parseSide(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = targetGroups - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const single = parseSide(ipv6Part);
    if (!single || single.length !== targetGroups) return null;
    groups = single;
  }

  if (embeddedV4Groups) {
    groups.push(...embeddedV4Groups);
  }
  return groups.length === 8 ? groups : null;
}

/**
 * Returns true if the supplied IPv4 or IPv6 literal falls in a private,
 * loopback, link-local, multicast, unspecified, documentation, or reserved
 * range (or if the address cannot be parsed cleanly).
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim();
  const zoneIdx = trimmed.indexOf("%");
  const withoutZone = zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;
  const unbracketed =
    withoutZone.startsWith("[") && withoutZone.endsWith("]")
      ? withoutZone.slice(1, -1)
      : withoutZone;

  const ipFamily = detectIpFamily(unbracketed);
  if (ipFamily === 4) {
    const octets = parseIpv4Octets(unbracketed);
    return octets ? isPrivateOrReservedIpv4Octets(octets) : true;
  }

  if (ipFamily === 6) {
    const groups = expandIpv6Groups(unbracketed);
    if (!groups) return true;

    const allZeroExceptLast = groups.slice(0, 7).every((g) => g === 0);
    // :: (unspecified) and ::1 (loopback)
    if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) {
      return true;
    }

    // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible (::/96)
    const isV4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      (groups[5] === 0xffff || groups[5] === 0);
    if (isV4Mapped) {
      const hi = groups[6]!;
      const lo = groups[7]!;
      return isPrivateOrReservedIpv4Octets([
        (hi >> 8) & 0xff,
        hi & 0xff,
        (lo >> 8) & 0xff,
        lo & 0xff,
      ]);
    }

    const g0 = groups[0]!;
    const g1 = groups[1]!;
    // fc00::/7 (Unique Local Addresses)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-local unicast)
    if ((g0 & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (Deprecated site-local)
    if ((g0 & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((g0 & 0xff00) === 0xff00) return true;
    // 100::/64 (Discard-only)
    if (g0 === 0x0100 && g1 === 0 && groups[2] === 0 && groups[3] === 0) {
      return true;
    }
    // 2001:db8::/32 (Documentation)
    if (g0 === 0x2001 && g1 === 0x0db8) return true;

    return false;
  }

  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!normalized) return true;
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".localdomain")
  ) {
    return true;
  }
  return false;
}

export interface ResolvedPublicHost {
  address: string;
  family: 4 | 6;
  allAddresses: Array<{ address: string; family: 4 | 6 }>;
}

/**
 * Resolves a hostname via DNS (or parses an IP literal directly) and rejects
 * private, loopback, link-local, multicast, or reserved network ranges.
 */
export async function resolveAndValidateHost(
  hostname: string,
): Promise<ResolvedPublicHost> {
  const cleaned = hostname
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (isBlockedHostname(cleaned)) {
    throw new Error(`Blocked internal or local hostname: ${cleaned}`);
  }

  const literalFamily = detectIpFamily(cleaned);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isPrivateOrReservedIp(cleaned)) {
      throw new Error(
        `Refusing connection to private or reserved IP address: ${cleaned}`,
      );
    }
    return {
      address: cleaned,
      family: literalFamily,
      allAddresses: [{ address: cleaned, family: literalFamily }],
    };
  }

  const { lookup } = await import(/* webpackIgnore: true */ "node:dns/promises");
  const records = await lookup(cleaned, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error(`Could not resolve DNS records for host: ${cleaned}`);
  }

  const validated: Array<{ address: string; family: 4 | 6 }> = [];
  for (const record of records) {
    const family: 4 | 6 = record.family === 6 ? 6 : 4;
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error(
        `Host "${cleaned}" resolved to private or reserved IP address (${record.address}).`,
      );
    }
    validated.push({ address: record.address, family });
  }

  return {
    address: validated[0]!.address,
    family: validated[0]!.family,
    allAddresses: validated,
  };
}
