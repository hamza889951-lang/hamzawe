/**
 * QueueCrypto — QM-1 / P1 (Foundations)
 *
 * CONTRACT: HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 §6.1 / §7.2.
 * Named per §14.4 (T-1): the contract's "Crypto" module is called QueueCrypto
 * so it cannot collide with another global in the single Apps Script namespace.
 *
 * Thin, stateless helper over Apps Script `Utilities`: SHA-256, HMAC-SHA256,
 * constant-time string comparison, URL-safe Base64 (UTF-8) and random hex.
 * Layer: Infrastructure. It owns no storage, no Calendar, no Sheets, no Clock.
 *
 * RETURN CONVENTION (§7.2): plain values (string / boolean), like DateUtils.
 * Invalid input FAILS LOUDLY with an Error whose `code` is
 * 'QUEUE_CRYPTO_INVALID_INPUT' (or 'QUEUE_CRYPTO_RUNTIME_FAILURE' when the
 * platform returns something unexpected). Callers in Application wrap these in
 * Result (CAS-008); this module never returns true/false to mean "error".
 *
 * Fail-closed choices worth knowing:
 *  - hmacSha256Hex refuses an EMPTY key, so an unconfigured secret can never
 *    produce a valid-looking signature.
 *  - constantTimeEqual is a pure comparison: callers must reject empty secrets
 *    themselves, because '' equals ''.
 *  - base64UrlDecode only accepts the canonical, unpadded URL-safe form
 *    (no '=', '+', '/'), and rejects any text whose bytes are not canonical
 *    UTF-8, so one payload has exactly one valid encoding.
 *  - randomHex draws from Utilities.getUuid() only. Math.random is never used.
 */
const QueueCrypto = {
  HEX_DIGITS: '0123456789abcdef',
  MAX_RANDOM_BYTES: 1024,

  _fail: function(fnName, code, reason) {
    var error = new Error('QueueCrypto.' + fnName + ': ' + reason);
    error.code = code;
    throw error;
  },

  _requireString: function(fnName, label, value) {
    if (typeof value !== 'string') {
      QueueCrypto._fail(fnName, 'QUEUE_CRYPTO_INVALID_INPUT', label + ' must be a string');
    }
  },

  /** Apps Script digests are SIGNED bytes (-128..127); mask before formatting. */
  _bytesToHex: function(fnName, bytes, expectedLength) {
    if (!bytes || typeof bytes.length !== 'number' || bytes.length !== expectedLength) {
      QueueCrypto._fail(fnName, 'QUEUE_CRYPTO_RUNTIME_FAILURE',
        'platform returned an unexpected digest length');
    }
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i] & 0xFF;
      out += QueueCrypto.HEX_DIGITS.charAt(b >> 4) + QueueCrypto.HEX_DIGITS.charAt(b & 0x0F);
    }
    return out;
  },

  /**
   * @param {string} text - UTF-8 text
   * @returns {string} 64 lowercase hex characters
   */
  sha256Hex: function(text) {
    QueueCrypto._requireString('sha256Hex', 'text', text);
    var digest = Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256,
      text,
      Utilities.Charset.UTF_8
    );
    return QueueCrypto._bytesToHex('sha256Hex', digest, 32);
  },

  /**
   * @param {string} key  - non-empty secret (UTF-8)
   * @param {string} text - message (UTF-8), may be empty
   * @returns {string} 64 lowercase hex characters
   */
  hmacSha256Hex: function(key, text) {
    QueueCrypto._requireString('hmacSha256Hex', 'key', key);
    QueueCrypto._requireString('hmacSha256Hex', 'text', text);
    if (key === '') {
      QueueCrypto._fail('hmacSha256Hex', 'QUEUE_CRYPTO_INVALID_INPUT', 'key must not be empty');
    }
    // Apps Script argument order is (value, key).
    var signature = Utilities.computeHmacSha256Signature(text, key);
    return QueueCrypto._bytesToHex('hmacSha256Hex', signature, 32);
  },

  /**
   * Constant-time string comparison. There is no early exit: the loop always
   * walks the longer of the two strings, and the length difference is folded
   * into the accumulator instead of returning at once.
   * @returns {boolean}
   */
  constantTimeEqual: function(a, b) {
    QueueCrypto._requireString('constantTimeEqual', 'a', a);
    QueueCrypto._requireString('constantTimeEqual', 'b', b);
    var longest = a.length > b.length ? a.length : b.length;
    var diff = a.length ^ b.length;
    for (var i = 0; i < longest; i++) {
      var ca = i < a.length ? a.charCodeAt(i) : 0;
      var cb = i < b.length ? b.charCodeAt(i) : 0;
      diff |= (ca ^ cb);
    }
    return diff === 0;
  },

  /**
   * URL-safe Base64 of the UTF-8 bytes of `text`, WITHOUT '=' padding.
   * @returns {string}
   */
  base64UrlEncode: function(text) {
    QueueCrypto._requireString('base64UrlEncode', 'text', text);
    if (text === '') return '';
    var encoded = Utilities.base64EncodeWebSafe(text, Utilities.Charset.UTF_8);
    if (typeof encoded !== 'string') {
      QueueCrypto._fail('base64UrlEncode', 'QUEUE_CRYPTO_RUNTIME_FAILURE',
        'platform returned a non-string encoding');
    }
    return encoded.replace(/=+$/, '');
  },

  /**
   * Inverse of base64UrlEncode. Accepts only the canonical unpadded URL-safe
   * form it produces; anything else throws QUEUE_CRYPTO_INVALID_INPUT.
   * @returns {string} decoded UTF-8 text
   */
  base64UrlDecode: function(text) {
    QueueCrypto._requireString('base64UrlDecode', 'text', text);
    if (text === '') return '';
    if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) {
      QueueCrypto._fail('base64UrlDecode', 'QUEUE_CRYPTO_INVALID_INPUT',
        'not canonical unpadded URL-safe Base64');
    }
    var padding = (4 - (text.length % 4)) % 4;
    var padded = text + (padding === 0 ? '' : (padding === 1 ? '=' : '=='));
    var decoded;
    try {
      decoded = Utilities.newBlob(Utilities.base64DecodeWebSafe(padded)).getDataAsString('UTF-8');
    } catch (e) {
      QueueCrypto._fail('base64UrlDecode', 'QUEUE_CRYPTO_INVALID_INPUT', 'undecodable input');
    }
    // Canonical check: one payload, one encoding (no trailing-bit malleability,
    // no invalid UTF-8 silently turned into replacement characters).
    if (QueueCrypto.base64UrlEncode(decoded) !== text) {
      QueueCrypto._fail('base64UrlDecode', 'QUEUE_CRYPTO_INVALID_INPUT',
        'non-canonical encoding');
    }
    return decoded;
  },

  /**
   * @param {number} bytes - integer 1..1024
   * @returns {string} 2*bytes lowercase hex characters from Utilities.getUuid()
   */
  randomHex: function(bytes) {
    if (typeof bytes !== 'number' || bytes % 1 !== 0 ||
        bytes < 1 || bytes > QueueCrypto.MAX_RANDOM_BYTES) {
      QueueCrypto._fail('randomHex', 'QUEUE_CRYPTO_INVALID_INPUT',
        'bytes must be an integer between 1 and ' + QueueCrypto.MAX_RANDOM_BYTES);
    }
    var needed = bytes * 2;
    var out = '';
    while (out.length < needed) {
      var hex = String(Utilities.getUuid()).replace(/-/g, '').toLowerCase();
      // UUID v4: nibble 12 is the fixed version '4', nibble 16 is the variant.
      // Both are non-random, so they are dropped (30 random hex chars remain).
      if (!/^[0-9a-f]{32}$/.test(hex) || hex.charAt(12) !== '4') {
        QueueCrypto._fail('randomHex', 'QUEUE_CRYPTO_RUNTIME_FAILURE',
          'Utilities.getUuid() did not return a version-4 UUID');
      }
      out += hex.substring(0, 12) + hex.substring(13, 16) + hex.substring(17);
    }
    return out.substring(0, needed);
  }
};
