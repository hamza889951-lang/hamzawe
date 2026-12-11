/**
 * QueueCache — QM-1 / P1 (Foundations)
 *
 * CONTRACT: HAMZAWE-QM1-QUEUE-MANAGEMENT-v1 §6.1 / §7.2 / package P1.
 * Named per §14.4 (T-1) (Cache → QueueCache).
 *
 * Thin wrapper over CacheService.getScriptCache(). In v1 its ONLY purpose is
 * login-attempt throttling (§6.1). The cache is best effort: entries can vanish
 * at any time, so nothing here may be treated as a source of truth.
 *
 * RETURNS Result (CAS-008) and NEVER throws:
 *   get(key)                -> ok(string) on hit, ok(null) on miss (read succeeded)
 *   put(key, value, ttlSec) -> ok({ ttlSec }) with the TTL actually applied
 *   remove(key)             -> ok(null)
 *   failures                -> fail('QUEUE_CACHE_*', ...)
 *
 * TTL is capped at 21600 seconds (the CacheService maximum). A TTL that is not
 * a finite number >= 1 is rejected, not guessed. Values are strings only.
 * Secrets must not be passed as keys or values by callers; error details never
 * echo the value.
 *
 * Layer: Infrastructure. No Sheets, no Calendar, no Clock, no Lock.
 */
const QueueCache = {
  MAX_TTL_SEC: 21600,
  MAX_KEY_LENGTH: 250,

  _validateKey: function(key) {
    if (typeof key !== 'string' || key === '' || key.length > QueueCache.MAX_KEY_LENGTH) {
      return Result.fail('QUEUE_CACHE_INVALID_KEY',
        'Cache key must be a non-empty string of at most ' + QueueCache.MAX_KEY_LENGTH + ' characters');
    }
    return null;
  },

  _cache: function() {
    var cache = CacheService.getScriptCache();
    if (!cache) throw new Error('CacheService.getScriptCache() returned no cache');
    return cache;
  },

  get: function(key) {
    var invalid = QueueCache._validateKey(key);
    if (invalid) return invalid;
    try {
      var value = QueueCache._cache().get(key);
      return Result.ok(value === undefined || value === null ? null : String(value));
    } catch (e) {
      return Result.fail('QUEUE_CACHE_READ_FAILED', 'Cache read failed',
        { reason: String(e && e.message ? e.message : e) });
    }
  },

  put: function(key, value, ttlSec) {
    var invalid = QueueCache._validateKey(key);
    if (invalid) return invalid;
    if (typeof value !== 'string') {
      return Result.fail('QUEUE_CACHE_INVALID_VALUE', 'Cache value must be a string');
    }
    if (typeof ttlSec !== 'number' || !isFinite(ttlSec)) {
      return Result.fail('QUEUE_CACHE_INVALID_TTL', 'Cache TTL must be a finite number of seconds');
    }
    var applied = Math.floor(ttlSec);
    if (applied < 1) {
      return Result.fail('QUEUE_CACHE_INVALID_TTL', 'Cache TTL must be at least 1 second');
    }
    if (applied > QueueCache.MAX_TTL_SEC) applied = QueueCache.MAX_TTL_SEC;
    try {
      QueueCache._cache().put(key, value, applied);
      return Result.ok({ ttlSec: applied });
    } catch (e) {
      return Result.fail('QUEUE_CACHE_WRITE_FAILED', 'Cache write failed',
        { reason: String(e && e.message ? e.message : e) });
    }
  },

  remove: function(key) {
    var invalid = QueueCache._validateKey(key);
    if (invalid) return invalid;
    try {
      QueueCache._cache().remove(key);
      return Result.ok(null);
    } catch (e) {
      return Result.fail('QUEUE_CACHE_REMOVE_FAILED', 'Cache remove failed',
        { reason: String(e && e.message ? e.message : e) });
    }
  }
};
