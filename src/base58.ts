/**
 * base58.ts
 * ---------
 * A tiny, dependency-free Base58 (Bitcoin alphabet) decoder.
 *
 * Why hand-rolled? Helius delivers un-parsed instruction data (like Metaplex's
 * CreateMetadataAccountV3) as a Base58 string. @solana/web3.js bundles bs58 but
 * doesn't export it cleanly, and the brief pins the dependency list — so rather
 * than add a package we decode it ourselves. This is small and well-tested logic.
 */

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// Build a reverse lookup: character -> value.
const BASE58_MAP: Record<string, number> = {};
for (let i = 0; i < ALPHABET.length; i++) {
  BASE58_MAP[ALPHABET[i]] = i;
}

/**
 * Decode a Base58 string into a Buffer.
 * Throws if the input contains an invalid character.
 */
export function base58Decode(input: string): Buffer {
  if (input.length === 0) return Buffer.alloc(0);

  // Big-number base conversion: accumulate into a byte array (base 256).
  const bytes: number[] = [0];
  for (const char of input) {
    const value = BASE58_MAP[char];
    if (value === undefined) {
      throw new Error(`Invalid Base58 character: '${char}'`);
    }
    // bytes = bytes * 58 + value
    let carry = value;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  // Leading '1's in Base58 represent leading zero bytes.
  for (let k = 0; k < input.length && input[k] === "1"; k++) {
    bytes.push(0);
  }

  // We built the number little-endian; reverse to big-endian byte order.
  return Buffer.from(bytes.reverse());
}
