"""Open a locked DCN chapter without Node. Same HMAC and AES-GCM steps as the reader module."""
import base64
import hashlib
import hmac
import json

# Seed for the current public reader module. A newer module id falls back to Node when present.
_SEEDS = {
    "1796100845": base64.b64decode("YVdGuT8RjDWkeQjt7s7mv53smMpLrcKBuGMs8erg8Bs="),
}

_SBOX = (
    0x63, 0x7C, 0x77, 0x7B, 0xF2, 0x6B, 0x6F, 0xC5, 0x30, 0x01, 0x67, 0x2B, 0xFE, 0xD7, 0xAB, 0x76,
    0xCA, 0x82, 0xC9, 0x7D, 0xFA, 0x59, 0x47, 0xF0, 0xAD, 0xD4, 0xA2, 0xAF, 0x9C, 0xA4, 0x72, 0xC0,
    0xB7, 0xFD, 0x93, 0x26, 0x36, 0x3F, 0xF7, 0xCC, 0x34, 0xA5, 0xE5, 0xF1, 0x71, 0xD8, 0x31, 0x15,
    0x04, 0xC7, 0x23, 0xC3, 0x18, 0x96, 0x05, 0x9A, 0x07, 0x12, 0x80, 0xE2, 0xEB, 0x27, 0xB2, 0x75,
    0x09, 0x83, 0x2C, 0x1A, 0x1B, 0x6E, 0x5A, 0xA0, 0x52, 0x3B, 0xD6, 0xB3, 0x29, 0xE3, 0x2F, 0x84,
    0x53, 0xD1, 0x00, 0xED, 0x20, 0xFC, 0xB1, 0x5B, 0x6A, 0xCB, 0xBE, 0x39, 0x4A, 0x4C, 0x58, 0xCF,
    0xD0, 0xEF, 0xAA, 0xFB, 0x43, 0x4D, 0x33, 0x85, 0x45, 0xF9, 0x02, 0x7F, 0x50, 0x3C, 0x9F, 0xA8,
    0x51, 0xA3, 0x40, 0x8F, 0x92, 0x9D, 0x38, 0xF5, 0xBC, 0xB6, 0xDA, 0x21, 0x10, 0xFF, 0xF3, 0xD2,
    0xCD, 0x0C, 0x13, 0xEC, 0x5F, 0x97, 0x44, 0x17, 0xC4, 0xA7, 0x7E, 0x3D, 0x64, 0x5D, 0x19, 0x73,
    0x60, 0x81, 0x4F, 0xDC, 0x22, 0x2A, 0x90, 0x88, 0x46, 0xEE, 0xB8, 0x14, 0xDE, 0x5E, 0x0B, 0xDB,
    0xE0, 0x32, 0x3A, 0x0A, 0x49, 0x06, 0x24, 0x5C, 0xC2, 0xD3, 0xAC, 0x62, 0x91, 0x95, 0xE4, 0x79,
    0xE7, 0xC8, 0x37, 0x6D, 0x8D, 0xD5, 0x4E, 0xA9, 0x6C, 0x56, 0xF4, 0xEA, 0x65, 0x7A, 0xAE, 0x08,
    0xBA, 0x78, 0x25, 0x2E, 0x1C, 0xA6, 0xB4, 0xC6, 0xE8, 0xDD, 0x74, 0x1F, 0x4B, 0xBD, 0x8B, 0x8A,
    0x70, 0x3E, 0xB5, 0x66, 0x48, 0x03, 0xF6, 0x0E, 0x61, 0x35, 0x57, 0xB9, 0x86, 0xC1, 0x1D, 0x9E,
    0xE1, 0xF8, 0x98, 0x11, 0x69, 0xD9, 0x8E, 0x94, 0x9B, 0x1E, 0x87, 0xE9, 0xCE, 0x55, 0x28, 0xDF,
    0x8C, 0xA1, 0x89, 0x0D, 0xBF, 0xE6, 0x42, 0x68, 0x41, 0x99, 0x2D, 0x0F, 0xB0, 0x54, 0xBB, 0x16,
)
_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1B, 0x36)


def _xtime(value):
    return ((value << 1) ^ 0x1B) & 0xFF if value & 0x80 else (value << 1) & 0xFF


def _mul(a, b):
    result = 0
    for _ in range(8):
        if b & 1:
            result ^= a
        high = a & 0x80
        a = (a << 1) & 0xFF
        if high:
            a ^= 0x1B
        b >>= 1
    return result


def _expand(key):
    words = [int.from_bytes(key[i:i + 4], "big") for i in range(0, 32, 4)]
    for index in range(8, 60):
        temp = words[index - 1]
        if index % 8 == 0:
            temp = ((temp << 8) | (temp >> 24)) & 0xFFFFFFFF
            temp = (
                (_SBOX[(temp >> 24) & 0xFF] << 24)
                | (_SBOX[(temp >> 16) & 0xFF] << 16)
                | (_SBOX[(temp >> 8) & 0xFF] << 8)
                | _SBOX[temp & 0xFF]
            ) ^ (_RCON[index // 8 - 1] << 24)
        elif index % 8 == 4:
            temp = (
                (_SBOX[(temp >> 24) & 0xFF] << 24)
                | (_SBOX[(temp >> 16) & 0xFF] << 16)
                | (_SBOX[(temp >> 8) & 0xFF] << 8)
                | _SBOX[temp & 0xFF]
            )
        words.append(words[index - 8] ^ temp)
    return words


def _add_round(state, words, index):
    key = b"".join(words[index * 4 + i].to_bytes(4, "big") for i in range(4))
    for i in range(16):
        state[i] ^= key[i]


def _encrypt_block(block, words):
    state = list(block)
    _add_round(state, words, 0)
    for round_index in range(1, 15):
        for i in range(16):
            state[i] = _SBOX[state[i]]
        shifted = state[:]
        for row in range(1, 4):
            for col in range(4):
                state[row + 4 * col] = shifted[row + 4 * ((col + row) % 4)]
        if round_index < 14:
            mixed = state[:]
            for col in range(4):
                a, b, c, d = mixed[4 * col:4 * col + 4]
                state[4 * col] = _mul(a, 2) ^ _mul(b, 3) ^ c ^ d
                state[4 * col + 1] = a ^ _mul(b, 2) ^ _mul(c, 3) ^ d
                state[4 * col + 2] = a ^ b ^ _mul(c, 2) ^ _mul(d, 3)
                state[4 * col + 3] = _mul(a, 3) ^ b ^ c ^ _mul(d, 2)
        _add_round(state, words, round_index)
    return bytes(state)


def _gf_mul(left, right):
    result = 0
    for bit in range(128):
        if (left >> (127 - bit)) & 1:
            result ^= right
        right = (right >> 1) ^ (0xE1000000000000000000000000000000 if right & 1 else 0)
    return result


def _ghash(hash_key, data):
    y = 0
    key = int.from_bytes(hash_key, "big")
    for offset in range(0, len(data), 16):
        block = data[offset:offset + 16]
        if len(block) < 16:
            block += b"\x00" * (16 - len(block))
        y = _gf_mul(y ^ int.from_bytes(block, "big"), key)
    return y


def _inc32(counter):
    prefix, tail = counter[:-4], int.from_bytes(counter[-4:], "big")
    return prefix + ((tail + 1) & 0xFFFFFFFF).to_bytes(4, "big")


def aes_gcm_decrypt(key, iv, data, aad=b""):
    if len(data) < 16:
        raise ValueError("short ciphertext")
    body, tag = data[:-16], data[-16:]
    words = _expand(key)
    hash_key = _encrypt_block(b"\x00" * 16, words)
    counter = iv + b"\x00\x00\x00\x01" if len(iv) == 12 else iv
    stream = b""
    block = counter
    while len(stream) < len(body):
        block = _inc32(block)
        stream += _encrypt_block(block, words)
    plain = bytes(left ^ right for left, right in zip(body, stream))
    def padded(value):
        return value + b"\x00" * ((-len(value)) % 16)

    lengths = (len(aad) * 8).to_bytes(8, "big") + (len(body) * 8).to_bytes(8, "big")
    expected = _ghash(hash_key, padded(aad) + padded(body) + lengths) ^ int.from_bytes(_encrypt_block(counter, words), "big")
    if expected.to_bytes(16, "big") != tag:
        raise ValueError("bad tag")
    return plain


def page_token(seed, path):
    mac = hmac.new(hmac.new(seed, b"tok", hashlib.sha256).digest(), path.encode(), hashlib.sha256).digest()[:16]
    return base64.urlsafe_b64encode(bytes([1]) + mac).decode().rstrip("=")


def decrypt_pages(seed, path, packed):
    token = page_token(seed, path)
    key = hmac.new(hmac.new(seed, b"enc", hashlib.sha256).digest(), token.encode(), hashlib.sha256).digest()
    raw = base64.urlsafe_b64decode(packed + "=" * (-len(packed) % 4))
    data = json.loads(aes_gcm_decrypt(key, raw[:12], raw[12:], path.encode()))
    urls = data.get("p") or []
    keys = data.get("s") or []
    pages = []
    for index, src in enumerate(urls):
        if not isinstance(src, str) or not src.startswith("https://"):
            continue
        key_value = keys[index] if index < len(keys) and isinstance(keys[index], str) else ""
        pages.append({"src": src, "key": key_value})
    if not pages:
        raise ValueError("empty pages")
    return pages


def seed_for(module_id):
    return _SEEDS.get(module_id or "")
